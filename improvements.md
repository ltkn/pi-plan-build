# pi-plan-build — improvements backlog

Audit of `extensions/pb/` against installed Pi 1.7.0, `npm run check` baseline
(363/363 pass). Each item has an ID for picking, severity, the cleanest fix,
caveats/trade-offs, and a proof test. Marked ✓ where the claim was reproduced
by executing pb's own code.

Classes: **COST** (model time / tokens) · **GATE** (gate & test correctness) ·
**SEC** (security & state integrity) · **HARD** (hardening & DX).

Suggested picking order is at the end. Nothing here is implemented yet.

---

## COST — model time and tokens

- [x] **COST-1 · P1 — Fresh runs re-pay Pi's default system prompt + whole `AGENTS.md` + skills catalog**
  **Done (hybrid):** `--system-prompt` + `--no-context-files --no-skills
  --no-prompt-templates` in `runner.ts`; `projectContextIndex` (`workspace.ts`)
  appends a bounded headings index (~291 chars here vs 38k file) to every
  fresh run's system prompt; fresh-role prompts (`MAP_FIRST_FRESH`, reviewer
  standards clause) tell roles to read sections on demand. Tests: unit +
  argv/index assertions in `research.test.mts`.
  `runner.ts:154–164` uses `--append-system-prompt`. ✓ Verified in Pi 1.7.0
  (`dist/core/system-prompt.js`): append *adds to* the default prompt, and
  `project_context` (all context files) and `skills` sections are appended
  even when a custom prompt replaces the preamble. Every reviewer/explorer/
  trier/writer/referee run therefore includes the full `AGENTS.md` (~9.6k
  tokens for this repo, cache-read every turn) — then `MAP_FIRST`
  (`prompts.ts:15`) sends the role to read it again with the read tool.
  **Clean fix:** pass `--system-prompt <sysFile>` (replaces preamble/tools/
  rules/docs) **plus** `--no-context-files --no-skills --no-prompt-templates`
  in `runFreshProcess`. For the reviewer, which needs project standards
  (`prompts.ts:415`), inject a bounded excerpt of `AGENTS.md` in pb's brief
  instead of inheriting the whole file.
  **Caveats:** (a) some users may *want* their skills visible to pb_try —
  make it uniform first, measure, then consider an opt-in config key;
  (b) assumes Pi ≥1.7 flag semantics (verified in installed dist; peer is
  `^1.7.0` — re-verify on bump); (c) mock-Pi tests must assert the new argv
  (`MOCK_ARGS_OUT` already exists).
  **Proof:** a test that renders argv for a fresh run and asserts the four
  flags; spot-check token counts before/after on a real run.

- [x] **COST-2 · P1 — Report tools don't `terminate`; schemas have no `maxItems`** ✓
  **Done:** `terminate: true` on all four report tools; `maxItems` 40
  (findings/results) / 12 (writer tests) in schemas, single-sourced as
  `MAX_FINDINGS`/`MAX_TEST_FILES` in `review-tools.ts` (review.ts/plan.ts
  import them). Caps kept aligned with enforcement rather than raised:
  a higher schema bound alone would bill output pb then discards.
  `review-tools.ts:82–113` returns plain text. Pi's `AgentToolResult.terminate`
  ("stop after this tool batch") is exactly for the report-then-stop shape pb
  already uses in main-session tools (`build.ts:81`). Without it every fresh
  reporting run buys one extra full-context turn. Arrays (`findings`,
  `results`, `tests`) are also unbounded in schema and only truncated after
  the model has paid output tokens for the excess (`review.ts:36,72`).
  **Clean fix:** `terminate: true` on all four report tools;
  `maxItems: 40` (findings/results), `12` (writer tests) in TypeBox schemas.
  **Caveats:** terminate only fires when *every* result in the batch sets it —
  if a model batches report+read it won't stop (harmless). Verify
  `agent_settled` still fires over RPC against real Pi, not just mock-pi.
  **Proof:** mock-pi reviewer run asserts process ends without extra turn;
  schema snapshot test.

- [ ] **COST-3 · P1 — All fresh roles inherit caller's model + thinking; writer has no knob** ✓
  `research.ts:288,346`, `review.ts:287`, `build.ts:530`, `plan.ts:394–395`.
  A session at thinking `high`/`xhigh` pays that rate on explorer (40 steps),
  trier, writer (80 steps), follow-up review, referee. Config defines
  reviewer/planner/explorer only (`config.ts:44–47`).
  **Clean fix:** add a `writer` role; ship per-role *thinking* defaults used
  only when the user configured neither the role nor (for thinking) a session
  level (e.g. explorer/referee/follow-up `low`, writer `medium`, full
  reviewer inherit). Keep model inheritance (capability parity matters more
  there) unless telemetry (COST-9) says otherwise.
  **Caveats:** quality risk is real for the full reviewer — don't cap it by
  default; Pi clamps unknown levels per model, so defaults are safe to ship;
  this is a behaviour change, call it out in CHANGELOG.
  **Proof:** config unit tests; a run with session thinking `xhigh` asserting
  explorer argv carries the default instead.

- [x] **COST-4 · P1 — Follow-up review embeds the diff twice; full review truncates head-only**
  **Done:** follow-up brief carries the fix diff + whole-change file list (no
  reference diff); both reviews assemble their diff per file under
  `REVIEW_DIFF_CHARS` (`assembleDiff`, review.ts) — under budget verbatim,
  over it water-filled per file with cut files named in a
  "Diff truncated — read these files in full" section.
  `review.ts:30–32,191–201` sends fix diff (≤150k chars ≈37k tok) **and**
  whole-change reference diff (≤60k) though the prompt says judge the fix
  diff (`prompts.ts:454`) and the reviewer has read tools. `capText`
  (`markdown.ts:37`) cuts at the head with no file list, so past 150k the
  reviewer PASSes a change it only partially saw.
  **Clean fix:** drop `referenceDiff`; send a changed-file list (reviewer can
  read). For the full review, budget per-repo/per-file: always emit every
  file's header, cap hunks per file, and list omitted files explicitly.
  **Caveats:** a fix breaking a *caller outside the fix diff* is the main
  loss — mitigated by the file list + read/grep tools; per-file budgeting is
  more code in `reposDiff` — keep the total cap as backstop.
  **Proof:** golden-prompt update; a >cap diff fixture asserting all file
  names appear in the brief.

- [x] **COST-5 · P2 — Re-runs on unchanged trees**
  **Done:** (a) *rejected after implementation*: a judged-tree guard on
  `/pb:review` collided with the designed silent-pass semantics (a human
  pass that says nothing records NO VERDICT and the status then names the
  review owed — pinned by an existing test), so a human-typed review
  always runs fresh; COST-5(a) closed as designed behaviour.
  (b) `/pb:check` records its gate (human authority, re-read after await);
  (c) `pb_done` reuses a recorded gate of either colour under the same
  `gateReuseKey` (lock + commands + formatted) on unchanged snapshots —
  never one only the human can settle; (d) referee rulings memoised by
  `ruledKey` (brief + locked hash + proposal) on the request, silences
  not memoised.
  (a) `/pb:review` always respawns a reviewer even when `pb_done` judged these
  bytes (`review.ts:283–298` vs guard at `build.ts:516`).
  (b) `/pb:check` always re-runs the gate and doesn't record it (`status.ts:38`),
  so the next `pb_done` pays again.
  (c) A **red** gate is never reused (`gate.ts:133` requires `ok`): `pb_done`
  twice with no edits re-runs build+locked+suite+lint+analyzers.
  (d) Headless: pending lock-change requests stay pending → referee re-runs
  every `pb_done` (`build.ts:384–387,806–807`).
  **Clean fix:** (a) same judged-tree early-out as `pb_done` unless the human
  typed new intent. (b) record the check result via the same `writeGate`
  path `/pb:review` uses (`review.ts:274`) — keep `/pb:check` itself always
  fresh (the human asked). (c) reuse a recorded red gate when snapshots +
  lock hash + config/stack hash unchanged; attempts still increment (the
  builder gets the same report instantly). (d) store ruling + content hash
  on the request; skip re-ruling while hash and brief hash are unchanged.
  **Caveats:** (c) assumes determinism — a flaky suite that went green on
  rerun now stays red until the tree moves (desired: that's the point of
  attempt counting); (d) brief edits (revision) must invalidate via brief hash.
  **Proof:** harness tests counting gate/reviewer invocations on replay.

- [x] **COST-6 · P2 — Lock retries restart the test writer from zero; broken-test loop unbounded**
  **Done:** previous attempt's tests seeded into the next writer's copy
  (in-memory per planning session, survives a failed red check, forgotten
  at lock/revision/plan-off/session end); unrunnable rounds counted on
  `lockRounds` and bounded at 3 with a stop-and-tell-the-human error;
  writer steps scale with behaviours (`writerSteps`: 40 floor, 80 cap).
  Each `pb_lock`/`pb_revise` makes a fresh workspace copy and writer run
  (`plan.ts:391`, `test-writer.ts:104`); `MAX_RED_ROUNDS=2` bounds only
  still-passing tests (`plan.ts:482–488`), unrunnable ones can loop forever.
  Writer steps fixed at 80 regardless of 1 vs 12 behaviours (`test-writer.ts:33`).
  **Clean fix:** seed the next writer's scratch copy with the previous
  attempt's test files (deterministic; avoids depending on Pi session-file
  resume semantics), extend the round counter to unrunnable failures, cap
  total rounds (~3) then throw a distinct "stop and surface to the human"
  error; scale steps with behaviour count (e.g. 30 + 8/behaviour, capped).
  **Caveats:** seeding must respect `parseNew` path rules (files that no
  longer parse get dropped by existing code); session-resume (`--session`)
  would also work but couples pb to Pi's session format — seeding is cleaner.
  **Proof:** harness two-round lock counting writer invocations and files.

- [x] **COST-7 · P2 — Uncapped injections into builder/reviser prompts**
  **Done (unified digest/index design, as approved):** `gateDigest` for all
  builder-facing gate text (bounded, failures counted + gate.json pointer;
  human posts keep the full report); `others` in builder prompts are a
  compact index + findings.json pointer; reviser gets the severest ten in
  full + index rest; `extra.*` >4000 chars warned in config notes, never cut.
  `lastGate` is full `gateReport` uncapped (`build.ts:234`; compaction caps
  4,000 at `build.ts:481`). `others` (P2s on direction) uncapped — up to 40
  whole findings (`report.ts:53–54`). Reviser's first message embeds all
  open findings (`plan.ts:613`). `extra.*` config strings unbounded
  (`config.ts:159–164`).
  **Clean fix:** cap each like the blocking list (10 by priority, "N more in
  the report"); `capText(gateReport(...), 4000)`; config note when an
  `extra.*` exceeds ~4,000 chars.
  **Caveats:** reviser can read `findings.json` itself — say so in the note;
  golden snapshots will change (reviewable diff, by design).
  **Proof:** prompt golden tests + a 40-finding fixture.

- [x] **COST-8 · P2 — Explorer/trier: no final-turn steer, uncapped returns, split re-asks**
  **Done as amended (cap rejected):** no return text is capped anywhere —
  a concluded answer/verdict is returned whole (briefs already bound its
  format). pb_try gained the final-turn steer (already RPC via its dialogs);
  pb_explore unchanged (print mode + salvage/re-ask). Last-text preference
  deferred unless COST-9 telemetry shows intermediate-text bloat.
  Reviewer/writer/referee get `finalTurn`+grace; explorer/trier are killed
  at budget with conclusion often still in thinking (`research.ts:229–230`),
  then re-asked as a second paid run. Returns are unbounded into the
  caller's context (`runner.ts:308–309`), re-billed every later turn.
  **Clean fix:** `finalTurn: { grace: 2 }` for both (trier already RPC);
  `capText` returns (~8,000 chars + truncation note).
  **Caveats:** forces RPC mode for explorer (slower startup, but it is the
  mode that can be steered); cap must not eat the answer's tail — cap head
  with explicit note.
  **Proof:** mock-pi explorer that hits budget then reports on steer.

- [x] **COST-9 · P2 — Token/cost telemetry collected, then discarded** ✓
  **Done:** `recordFreshRun` at all five fresh-run sites writes pb's log
  (`type:"run"`, tokens by kind + peakContext, cost, turns, ms) and calls
  Pi 1.8 `appendUsage` (guarded: log-only on Pi 1.7); runner captures
  provider/model + cost breakdown. `costLine` sums runs since planning:
  "N fresh runs · X tokens · $Y". No caps anywhere; exact numbers stored.
  `runner.ts:288–296` accumulates tokens+cost; no caller passes `onUsage`.
  Only reviewer `outputTokens` logged. `costLine` reports wall-clock only —
  pb_try/explore/writer/referee spend invisible, so COST-3/COST-4 tuning is
  guesswork. Main-session usage is readable via `ctx.sessionManager`
  entries / `ctx.getContextUsage()` (Pi 1.7) — unused.
  **Clean fix:** append `{type:"run", role, tokens, cost, peakContext,
  turns, ms}` in `runFresh` callers (mirror `build.ts:595`); totals in
  `costLine`/`/pb:status`. Builder/planner turns: sum session-entry usage
  at report time.
  **Caveats:** usage shapes vary by provider (runner already normalises
  defensively); log growth trivial. Do this *before* COST-3/4 defaults so
  the tuning is measured.
  **Proof:** unit test on log→costLine totals with a synthetic log.

- [x] **COST-10 · P3 — No wall-clock bound on reviewer/referee; explorer default unlimited**
  **Rejected (human decision):** wall-clock defaults are dangerous for
  genuinely long-running tasks — this repo's own log shows legitimate
  reviews taking 4.5–17.3 minutes (15k–33k output tokens), so a 1800s
  default sits within 2× of observed-legit and converts slow-but-real work
  into NO VERDICT + a full re-run. A token-budget redesign (output-token
  ceilings ~8× observed, steer-then-stop) and an opt-in wall clock
  (default off) were both offered and also declined: step budgets + idle
  timers stand as the only bounds. Revisit only if COST-9 telemetry shows
  a runaway-spend pattern in practice.

- [ ] **COST-11 · P3 — pb_try/writer copy the whole workspace per call**
  `research.ts:182–202`: full copy + `git init`+commit per repo, encouraged
  6× in parallel (`executionMode:"parallel"`), eating `tryTimeoutSec`.
  **Clean fix (preferred):** pool copies keyed by `treeId` (already computed,
  `workspace.ts:363`) with the gate-workspace lease pattern; reset between
  uses with `git reset --hard` + clean in the scratch repo (it's already a
  committed repo), then re-link installs. Fallback per-call copy on lease
  contention.
  **Caveats:** trier's writes must never leak between calls — reset must be
  verified (hash the tree after reset); parallel calls need distinct pool
  entries; APFS `clonefile`/`cp --reflink` is a simpler alternative where
  available but platform-variable. Higher effort — measure copy time first
  (COST-9) and only build if it dominates.
  **Proof:** two sequential pb_try calls reusing one copy with isolation test.

- [x] **COST-12 · P3 — Planner compaction uses Pi's LLM summarizer; build compaction duplicates a 20k tail**
  **Done (proactive design, as approved):** planning/revising sessions
  trigger `ctx.compact({customInstructions})` from `turn_end` at
  min(55% of window, 200k tokens), with ledger-preservation instructions;
  Pi's machinery (cut point, split turns, iterative summary) and its own
  at-limit default remain the fallback. Build compaction unchanged:
  programmatic summary + Pi's 20k tail (continuity kept; COST-7's digest
  already bounded the worst overlap).
  Only build registers `session_before_compact` (`build.ts:460`) — an
  exemplary zero-model-call summary. Planner/reviser sessions get Pi's
  default model summarisation at planner thinking, lossy exactly where the
  Decided ledger matters. Build's summary *retains* Pi's ~20k recent tail
  (`build.ts:488`), duplicating state-derived content every later turn.
  **Clean fix:** state-derived compaction for revisers (brief + findings are
  on disk); for pre-lock planners document `compaction.modelOverrides` with
  a cheap model. Consider retain-none for build (`firstKeptEntryId: null`,
  Pi 1.7 `CompactionEntryDraft`).
  **Caveats:** retain-none loses in-flight reasoning not yet in state —
  quality trade-off, measure with COST-9 first; planner compaction can't be
  fully state-derived pre-lock (the plan lives in conversation).
  **Proof:** compaction summary contents for reviser fixtures.

- [ ] **COST-13 · P3 — Prompt micro-trims and Pi affordances**
  `LOCK_RULES` (~2.5k chars) rides every planning turn though only needed at
  lock (`prompts.ts:90–102,129`): emit as a second section only when
  `lockRequested(session)`. Planning sessions still declare `write`/`edit`
  that the guard blocks (`plan.ts:718–721`) — `pi.setActiveTools()` can
  remove them (must restore on transition to build via `--here`).
  `--offline` never passed (`runner.ts:154`) — one flag.
  **Caveats:** setActiveTools restore logic is a new state edge (forgetting
  breaks `--here` builds); each trim needs golden-snapshot review; `--offline`
  may break users whose first-ever run needs a catalog fetch (Pi falls back
  to bundled models — verify).
  **Proof:** golden tests; harness `--here` build still writes files.

---

## GATE — gate & test correctness

- [x] **GATE-1 · P1 — Runner detected by keyword anywhere in command/path** ✓
  `test-reports.ts:87–114,316–348`, `locked-tests.ts:43–54`. Verified: locked
  script `acceptance/vitest-compat.mjs` exits 0 but `runTests` →
  `noTests=true` → gate red forever. A `node --test` suite under `vitest/`
  gets vitest flags and fails. Detection matches `\bvitest\b` in file paths.
  **Clean fix:** one `runnerOf(command, root)` deciding from the *executable
  position*: `argv[0]` basename for argv commands; first shell token for
  shell commands, resolving `npm/pnpm/yarn/bun (run) test[:name]` to the
  script's first token. Unknown shape → no report expectation (exit code
  decides) instead of guessing. A plain `node <file>` never enters
  framework branches.
  **Caveats:** shell chains (`cd x && npm test`) need first-token-after-`&&`
  handling — keep it conservative: unrecognised ⇒ exit-code-only.
  **Proof:** regression tests with `vitest-compat.mjs` and `tests/vitest/`
  fixtures (both verified failing today).
  **Done (option B, as approved):** `runnerHitOf` in test-reports.ts is the
  one decision for gate, lock classification and script hashing — argv[0]
  basename / shell segment head, `node` only with leading `--test`, pm
  scripts recursed (runner must end the script for forwarded flags), one
  literal leading `cd` peeled, exactly one runner segment or undefined.
  Reporter flags splice at the runner segment's end (`--` only via a
  package manager). Unknown ⇒ exit-code-only and one pb-log line
  (`type:"runner"`), never a dialog; a plain `node <file>` is recognised
  as plain and logged nowhere. `python -m pytest`/`uv run pytest` now
  classify native as the gate already expected.

- [x] **GATE-2 · P1 — Pre-existing tests deselectable via runner config (false green)** ✓ mechanism
  **Done (option A, as approved):** `runnerConfigInputs` (locked-tests.ts)
  records per detected runner, beside the script hash: whole config files
  (vitest/jest configs, Gradle build files), package.json `jest`/`vitest`
  JSON subtrees, ini sections (pytest), cargo `[[test]]`/`autotests` text,
  Maven surefire/failsafe blocks + skip properties, vite.config `test:`
  block. Absent candidates hash as empty, so creating one mid-build trips
  too. Dependency edits outside the hashed part do not trip (proven per
  ecosystem); Gradle is whole-file by necessity. Settled through the
  existing flow with the dialog generalised ("Accept the new jest
  config", matched by path+part+script). Verified false green first
  (real cargo: `autotests=false` + one `[[test]]` → gate green with the
  failing file untouched), then red after. Suite-count baseline deferred
  unless a leak shows.
  `weakening()` compares test-file contents only (`diff-checks.ts:43–66`);
  lock hashes only the npm test *script string* (`plan.ts:830–835`). Editing
  `vitest.config`, Jest config in `package.json`, surefire `<excludes>`,
  `pytest.ini addopts`, `Cargo.toml autotests=false` excludes failing
  pre-existing tests invisibly: exit 0 + non-empty report = green. Locked
  cases are protected; pre-existing ones are not — AGENTS.md's "a case the
  project's config deselects … gate is red" currently holds only for locked
  files.
  **Clean fix:** extend `commandInputs` to runner-config inputs per
  ecosystem (vitest/jest config files + the `jest`/`vitest` keys of
  `package.json` as JSON subtrees; `pom.xml` surefire section;
  `pytest.ini`/`setup.cfg`/`pyproject.toml` pytest section; `Cargo.toml`
  test-target sections). Reuse the existing settle flow:
  `changedCommandInputs` → `humanOnly` → `settleWithHuman` "accept new
  test script" generalised to "accept new runner config".
  **Caveats:** hashing whole `pom.xml`/`Cargo.toml` would false-positive on
  legitimate dependency edits — hash only the relevant subtree/keys, accept
  some imprecision; suite-count baseline (record total at lock, require ≥)
  is stronger but costs a full suite run at lock — defer unless config
  hashing proves leaky.
  **Proof:** harness: builder edits `vitest.config` to exclude a failing
  test → gate red/humanOnly, not green.

- [x] **GATE-3 · P1 — Builder can patch real `node_modules`; gate links it live**
  **Done (both layers, as approved):** (1) `node_modules` is forbidden to
  the build by segment (`writableIn` segments, file-tool guard) and by
  enumerated path in the sandbox (build and planning), and installer
  verbs are asked about in the build like everywhere else (they were
  `installs: false` there: a sandboxed install now asks, and approved
  runs outside the sandbox, instead of half-failing on the deny).
  (2) The gate copy no longer links the live install: `cloneInstalls`
  copy-on-write clones it per run (`cp -cR`/`--reflink=always`), falling
  back to the old link only where no clone is possible. Residuals: a
  `node_modules` created inside one sandboxed command (script-internal
  writes to a not-yet-existing install) escapes the kernel deny;
  `patch-package` workflows take the approved-shell path; a human
  editing the install by hand remains trusted.
  Guard blocks `.pi/` + locked files only (`build.ts:303–312`); snapshots
  exclude gitignored installs; gate copy symlinks the real install
  (`gate-workspace.ts:196–201`). Editing the installed runner/assert library
  makes gate prove a tree a fresh install would fail. Distinct from the
  documented package-cache gap: this install is in-tree and linked live.
  **Clean fix:** treat any `node_modules` path segment in a change repo as
  forbidden for file tools (`build.ts` guard) and shell (`buildBounds.
  forbidden` + sandbox protect). Legitimate installs already go through the
  human ask-dialog and run outside the sandbox — that path stays.
  **Caveats:** pnpm's `.pnpm` store lives under `node_modules` — same block
  applies (fine); `patch-package` workflows need the human-approved shell
  path (acceptable friction); a human editing `node_modules` by hand
  mid-build remains trusted — documented residual.
  **Proof:** harness write/edit/shell into `node_modules/...` refused/asked.

- [x] **GATE-4 · P1 — Daemonised grandchild defeats timeout and Esc** ✓
  **Done (exit+drain design as analysed):** `runCommand` resolves on the
  main process's `exit`; streams already ended resolve at once, streams
  still open drain for 250ms then are destroyed with a marker line in the
  output and the process group put down (SIGKILL, best-effort).
  `timedOut`/`aborted` are decided by whether the main process had
  exited, not by when resolution happens — which also removes the false
  timeout for a main process that exits in time under a chatty
  grandchild. Escalation timer is stored and cleared at resolution.
  Residual: a `setsid` daemon survives (unreachable by group kill); it no
  longer blocks the gate, the timeout, or Esc.
  `command.ts:49–97` resolves on `close` (stdio EOF). Verified: main exits 0
  instantly, `setsid` grandchild inherits stdout and sleeps 6s →
  `runCommand(timeoutSec:2)` returns at 6070ms, `timedOut=true, ok=false`.
  Long-lived grandchild (leaked dev server) hangs the gate until it dies;
  group-kill can't reach the escaped group.
  **Clean fix:** resolve on `exit` + short drain grace (≤250ms waiting for
  stdio end), then destroy streams and resolve with the exit code;
  `timedOut` only if the process hadn't exited by the deadline.
  **Caveats:** tail output may truncate for fast-exiting chatty processes —
  the drain grace covers the common case; ensure the SIGKILL escalation
  timer can't fire after resolution (already `unref`'d/closed-guarded).
  **Proof:** unit test with python `os.setsid()` sleeper (verified failing
  today) + normal-command regression.

- [x] **GATE-5 · P1 — Submodules: gate copy is an empty directory**
  **Done (option 1 as analysed):** the gate copy materialises each
  recorded gitlink at its recorded commit (`git clone --shared` +
  detached checkout, nested to depth 3, `.git` dropped) instead of
  judging an empty directory — clone+checkout, not `git archive`, whose
  `export-ignore` can omit files a build needs. `submoduleProblems`
  refuses by name at lock and at gate validation when a submodule is not
  checked out or carries uncommitted changes (the snapshot records its
  commit, so dirty contents would silently not be judged); a recorded
  commit missing from the live store fails materialisation by name. No
  interim lock refusal: the lock checks are the permanent form of it for
  the cases that cannot be materialised.
  `stageTree` records gitlinks (`workspace.ts:347–360`); `read-tree`/
  `checkout-index` materialise empty dirs (`gate-workspace.ts:86–107`).
  Submodule changes are invisible to snapshots/diffs/hygiene; builds
  compiling submodule sources fail in the copy. (pb_try handles submodules;
  gate doesn't.)
  **Clean fix (two-step):** short-term — refuse at lock with a clear error
  naming the submodule path. Proper — materialise recorded gitlinks by SHA
  (`git -C <sub> archive <recorded-sha>`) into the gate copy at reset,
  mirroring `research.ts` copy logic but keyed to the recorded SHA, not the
  live checkout.
  **Caveats:** materialising from the live checkout would judge bytes the
  snapshot didn't record (dirty/different-HEAD submodule) — SHA-keyed
  archive avoids that but fails if the object isn't present locally (then
  refuse loudly); effort is non-trivial, hence the interim refusal.
  **Proof:** fixture repo with submodule built in gate copy.

- [x] **GATE-6 · P1 — pnpm/yarn/bun test commands are blind spots** ✓
  `expectsReport("pnpm test") === false`, `nativeRunnerOf("pnpm test") ===
  undefined` (verified; same yarn). The script is never hashed as a command
  input (swap to `exit 0` → vacuous green), native locked tests refused
  under pnpm, `npm run test:unit` expands the wrong script.
  **Clean fix:** shared script resolution (with GATE-1): regex
  `^(npm|pnpm|yarn|bun) (run )?test(:[-\w]+)?\b` → script name →
  `packageScript(root, name)`; use in `nativeRunnerOf`, `expectsReport`,
  `changedCommandInputs` (hash *that* script).
  **Caveats:** yarn/bun `test` semantics match npm for scripts; `bun test`
  could mean bun's own runner — script named `test` in package.json still
  takes precedence under bun-run semantics; document.
  **Proof:** matrix unit tests over npm/pnpm/yarn/bun × plain/:named.
  **Done (with GATE-1):** `testScriptName` resolves npm/pnpm/yarn
  `[run] test[:name]` and `bun run <name>` (bare `bun test` = bun's own
  runner → unrecognised, correcting the caveat above); the lock records
  the resolved script's name on its command input (`LockedFile.script`,
  old locks default to "test") and the gate hashes that script.
  `nodeTestGlobs` reads the resolved script too.

- [ ] **GATE-7 · P2 — Cargo locked proof ambiguous across workspace members**
  Uniqueness of `tests/<t>.rs` enforced only at lock (`locked-tests.ts:94–95`);
  gate merges batches by `Running tests/<t>.rs` string (`:145–153`), so a
  same-named target added in another crate during the build can satisfy the
  exact-count rule while the original crate drops the file. JUnit has the
  `moduleOfReport` guard; cargo has none.
  **Clean fix:** re-run the uniqueness check against the gate snapshot's
  file list inside the gate (pass snapshot paths to `proveLocked` or check
  in `gate.ts` before proving): >1 matching `tests/<t>.rs` → proof fails
  naming the ambiguity.
  **Caveats:** needs the snapshot file list plumbed through (already have
  `changedFiles`/ls-files helpers); consistent with classify's existing refusal.
  **Proof:** workspace fixture with duplicate target names.

- [ ] **GATE-8 · P2 — Production files ending in "it" classify as tests** ✓
  `isTestPath("src/Audit.java") === true` (also `Commit.java`) — the
  `[^/]*(Test|…|IT|…)\.java` branch under the `i` flag (`diff-checks.ts:9–12`).
  A secret added there is downgraded blocking→note (`:102`).
  **Clean fix:** split `TEST_FILE` into a case-insensitive part (JS/Python/
  dirs) and a case-sensitive JVM part requiring a capital-letter boundary:
  `(?:Test|Tests|TestCase|IT|ITCase|Spec)\.(java|kt|…)` — `Audit`/`Commit`
  (lowercase "it") stop matching; `MyIT`/`MyTest` still do.
  **Caveats:** lowercase `*test.java` files exist in the wild — they'd stop
  being treated as tests by weakening/hygiene (locked classification uses
  runner-specific `JUNIT_FILE` separately, unaffected).
  **Proof:** unit table Audit/Commit/Visit=false, MyTest/MyIT=true.

- [ ] **GATE-9 · P2 — Case/assert counting is lexical over raw text** ✓
  Verified: `// @Test` inflates a locked count (1 real case counted as 2 →
  unreachable proof → perpetual red); `// expect(` comments compensate
  deleted real assertions (defeats `weakening()`, and the referee's hard
  gate — see SEC-9). `test.each([f(x)])` undercounts (regex stops at `)`).
  **Clean fix:** strip comments and strings before counting, one helper in
  `diff-checks.ts` shared by lock/proof/weakening/referee. Heuristic
  stripper for the supported families (JS/TS/Java/Kotlin/C#/Rust/Go/Python):
  handle `' " \`` strings, `//`, `/* */`, `#` (Python only), template
  literals conservatively (treat as string).
  **Caveats:** a heuristic stripper can be fooled by regex literals/dynamic
  strings — strictly better than raw text, not perfect; never let counts be
  the *sole* proof (report attribution already isn't). Label remaining
  figures "lexical".
  **Proof:** fixtures with `@Test`/`expect(` in comments and strings.

- [ ] **GATE-10 · P2 — Renames are delete+add**
  `--no-renames` (`workspace.ts:493`): renaming a test file reports
  "deleted" (builder can't recreate without duplicate-class errors → burns
  attempts to a pause); hygiene re-scans every line of a moved file
  (pre-existing secret blocks). (`diff-checks.ts:50–52,90–107`)
  **Clean fix:** rename-aware diff for weakening/hygiene only:
  `git diff --find-renames=<threshold>` mapping old→new; compare counts
  across the rename; hygiene scans only genuinely added lines.
  **Caveats:** similarity detection on huge diffs costs time; threshold
  tuning (default 50% catches pure moves); keep `--no-renames` for the
  review diff (reviewer sees move as delete+add — acceptable there).
  **Proof:** harness rename-a-test-file gate run.

- [ ] **GATE-11 · P2 — Format check always "passed"**
  Formatter exit/timeout discarded; check pushed as passed
  (`gate.ts:163–168`). Intermediate state may be partially formatted.
  For stacks with no build step (Python `ruff format` on syntax-broken
  file) nothing downstream necessarily catches it.
  **Clean fix (middle path):** exit≠0 stays non-failing (lint judges the
  result — current intent), but *timeout/abort* → failed check; surface
  formatter output tail as a note when exit≠0. Record honestly in the
  check outcome.
  **Caveats:** formatter timeouts can be slow-test-machine flake — they
  already cost a full gate timeout; formatter writing to locked files via
  module fan-out (rustfmt) still surfaces as lock failure (correct, keep).
  **Proof:** gate fixture with hanging/syntax-broken formatter.

- [ ] **GATE-12 · P2 — Vanished `others` sibling silently skipped**
  `tree === undefined → continue` (`gate.ts:209–211`): deleting `../web`
  (or its `.git`) during the build never enters `unattributed` — contrast
  `changeRepos`, which throws for lock repos.
  **Clean fix:** missing tree → `unattributed.push(name)` (routes to the
  existing human-only settle flow).
  **Caveats:** temporarily unmounted sibling (network FS) pauses the build
  for the human — correct per the humanOnly design.
  **Proof:** gate fixture deleting an others sibling.

- [ ] **GATE-13 · P2 — JUnit discovery brittleness**
  `test-reports.ts:263–310`: walk depth 5, literal `src` segment prunes
  search, symlinked report dirs skipped, silent `slice(0,500)` in readdir
  order (locked module may fall off — non-deterministic), custom
  `reportsDirectory` outside `target/` leaves `module === undefined ≠ ""`
  so a root-module locked test never proves. `clearReportDirs`
  (`gate-workspace.ts:50–68`) traverses differently from the search (C8/G14).
  **Clean fix:** one shared walker (same dirs, both sides); depth 8;
  sorted entries; cap raised with explicit overflow → report treated as
  unreadable (fail, named) instead of silent partial; module fallback:
  report dir directly under repo root → module `""`.
  **Caveats:** deeper walks cost time on huge trees (bounded by depth+cap);
  symlink following must stay off (security posture) — only the root
  `node_modules`-style links matter, report dirs are real dirs in practice.
  **Proof:** fixtures: deep module, custom reportsDirectory, >500 reports.

- [ ] **GATE-14 · P2 — JUnit evidence window `[marker, ∞)` accepts future-mtime/planted files**
  `gate.ts:243`, `test-reports.ts:283` (mtime ≥ sinceMs, no upper bound);
  `clearReportDirs` skips dot-dirs that the search includes, so a planted
  `.cache/surefire-reports/*.xml` survives warm reset. Adjacent to the
  documented forgery gap, but the stale/planted variants are cheap to close.
  **Clean fix:** accept `mtime ∈ [sinceMs, readTime + ε]` (ε ~5s for clock
  skew); make both traversals identical (GATE-13's shared walker).
  **Caveats:** coarse mtime granularity on some filesystems — ε absorbs it;
  doesn't close deliberate in-run forgery (documented gap, unchanged).
  **Proof:** future-mtime XML fixture rejected.

- [ ] **GATE-15 · P2 — Cargo colour output loses attribution** ✓ (audit-verified)
  `CARGO_TERM_COLOR=always` (env or `.cargo/config`): cases parse but
  `file` undefined (ANSI-prefixed `Running` line) → locked proof
  permanently red while suite passes (`test-reports.ts:210`, `stack.ts:50`).
  **Clean fix:** strip ANSI escapes in `parseCargoTest` input; also pin
  `CARGO_TERM_COLOR=never` for gate cargo commands via `command.env`.
  **Caveats:** stripping must run before the batch checksum parsing (it
  already validates counts — keep that); env pin only where pb renders the
  command (suite via shellCommand can carry env too).
  **Proof:** coloured cargo output fixture parses with file attribution.

- [ ] **GATE-16 · P2 — Bare `node --test` and `node --test <dir>` refused as native** ✓
  `locked-tests.ts:57–61,100–103`: no-pattern and directory forms refuse
  ("no file pattern pb can read") though Node runs the file in both forms.
  **Clean fix:** no file args → Node's default globs (match rel against
  Node's documented default patterns: `**/*.test.{js,mjs,cjs}`,
  `**/test-*.{js,…}`, files under `test/` dirs…); directory arg → prefix
  match (`rel` under the dir and matching default-ish test naming).
  **Caveats:** Node's defaults shifted across versions — pin to the floor
  version's rule (engines ≥22.19) and note it.
  **Proof:** classify fixtures for bare/dir forms.

- [ ] **GATE-17 · P2 — Classify checks filename, not collectability**
  `locked-tests.ts:43–54,80–104`: vitest/jest `include/exclude`, pytest
  `testpaths`/`python_files`, cargo `autotests=false`/`[[test]]`, surefire
  includes/excludes never consulted; `mvn verify`/`gradlew check`
  unrecognised as test commands. A locked test the suite won't collect
  locks happily (filtered red-check may even pass) then can never prove —
  surfacing as a builder attempt instead of a config question.
  **Clean fix (incremental):** (1) recognise `mvn verify`/`gradle check` as
  test commands (report attribution identical). (2) When gate proof fails
  with "did not run it at all", route to `humanOnly` (config question)
  rather than spending builder attempts. (3) Later, per-runner cheap config
  reads (pytest `testpaths`, pom includes) in `classifyLockedTest`.
  **Caveats:** partial config parsing diverges from real runner semantics —
  (2) is the safe 80%; (3) only where a single obvious key decides.
  **Proof:** `testpaths`-excluded locked test → humanOnly pause, no attempt spent.

- [ ] **GATE-18 · P2 — Stack detection precedence; Python detection narrow**
  `stack.ts:33–60` first-match-wins: pom/gradle beat package.json,
  package.json beats cargo/go/pytest, `tsconfig.json` beats Cargo for
  build — hybrid repos silently leave one ecosystem unrun (green gate).
  Python detected only via root `pyproject.toml|pytest.ini|setup.cfg`;
  detected `pytest -q` assumes pytest on PATH.
  **Clean fix:** widen Python detection (`requirements.txt` + `tests/test_*.py`
  presence, `tox.ini`, `setup.py`); when >1 ecosystem is present at a repo
  root, emit a config note naming the precedence and the
  `commands.<repo>.test` override. Full multi-ecosystem gate runs are a
  design change — defer.
  **Caveats:** notes on every gate for monorepos could be noise — emit once
  per lock (config notes path already exists); running all ecosystems
  doubles gate time — explicitly not proposed now.
  **Proof:** stack unit tests for hybrid roots.

- [ ] **GATE-19 · P2 — Snapshot silently drops untracked files >20MB**
  `workspace.ts:29,347–360`: excluded from `git add`, hence absent from the
  gate copy and invisible to `treesUnchanged` — edits to such a file never
  invalidate a prior green/review. Tracked files face no limit (inconsistent).
  **Clean fix (middle path):** keep the exclusion (repos with large
  untracked data must keep working) but *name* excluded files in the gate
  result notes and final report ("N files >20MB not judged"), and include
  size+hash of excluded files in the tree-change comparison so edits at
  least invalidate reuse.
  **Caveats:** hashing a 2GB file per snapshot is the cost the cap exists
  to avoid — hash only on `treesUnchanged`/gate paths, stat-only (size+
  mtime) elsewhere; a hard refusal variant would be a breaking change —
  only as opt-in config if wanted.
  **Proof:** >20MB untracked fixture named in report; edit invalidates green.

- [ ] **GATE-20 · P2 — One shared mutable gate copy across repos**
  Copies sit side by side under one root (`gate-workspace.ts:177–201`);
  repo A's (unsandboxed) gate command can overwrite repo B's non-locked
  copy files before B's suite runs — `verifyLocked` covers only locked
  bytes. `emptyDir` follows a planted `pb-reports` symlink and deletes its
  target's contents (`:70–72`); `resetCopy` follows planted copy-dir links.
  Builder *is* in the threat model, and its build script is code pb runs.
  **Clean fix:** (1) lstat-refuse/recreate symlink entries for `pb-reports`
  and copy dirs in `emptyDir`/`resetCopy` (mirror the existing ownership
  checks for the `pb-gate` roots). (2) Proper: per-repo roots so no command
  can name another repo's copy path; or pre-repo verification that each
  copy still matches its snapshot for non-locked files (hash via git status
  in copy — cost O(tree)).
  **Caveats:** (2a) layout refactor touches lease/sweep logic; (2b) hash
  verification per repo adds gate latency on big trees. (1) is cheap do-now.
  **Proof:** planted-symlink fixtures; cross-repo overwrite attempt red.

- [ ] **GATE-21 · P3 — `linkInstalls` layout assumptions**
  `workspace.ts:422–458`: symlinked root `node_modules` skipped
  (`Dirent.isDirectory()` false for links), installs beyond depth 6 /
  count 200 silently dropped (which ones depends on readdir order),
  Yarn-PnP (`node_modules` absent) gets nothing — all surface as opaque
  module-not-found reds.
  **Clean fix:** follow a symlinked root `node_modules`; sort traversal;
  return dropped-install paths as gate notes naming them; detect
  `.pnp.cjs`/`.pnp.loader.mjs` → note "Yarn PnP not linked into gate copy"
  (PnP files themselves are typically tracked and travel with the snapshot).
  **Caveats:** caps exist for symlink-loop safety — keep them, just report.
  **Proof:** fixtures: symlinked node_modules, PnP presence note.

- [ ] **GATE-22 · P3 — No gate-wide budget; unbounded file-list argv**
  `gateTimeoutSec` (1800s default) applies *per command* × locked tests +
  suite + lint + analyzers (`gate.ts:142,228–289`) — a pathological gate
  runs for hours (only Esc). `words()` joins all changed files into one
  shell string (`stack.ts:30,110–114`) — very large changes hit E2BIG.
  **Clean fix:** optional `gateBudgetSec` (0 = legacy per-command only);
  pass `min(perCommand, remaining)` into each `runCommand`. Chunk formatter/
  analyzer file lists (batches of ~100) in `stack.ts`.
  **Caveats:** a budget default >0 could false-time-out huge legitimate
  suites — default 0, document; chunking changes formatter invocation count
  (harmless, format checks are per-command rows — aggregate status).
  **Proof:** budget-exhaustion fixture; 500-file format fixture.

- [ ] **GATE-23 · P3 — Gate commands inherit pb's whole environment**
  `command.ts:54–55`: inherited `GIT_DIR/GIT_WORK_TREE/GIT_INDEX_FILE`
  (pb launched from a hook/script) make project git in the copy act on the
  real repo; `CARGO_TERM_COLOR` triggers GATE-15; `NODE_TEST_CONTEXT`
  pollutes `node --test` children (pb's own test suite already deletes it
  manually, `test/reports.test.mts:104`).
  **Clean fix:** scrub for gate/red-check commands: drop `GIT_*` steering
  vars (`GIT_DIR`, `GIT_WORK_TREE`, `GIT_INDEX_FILE`, `GIT_OBJECT_DIRECTORY`,
  `GIT_ALTERNATE_OBJECT_DIRECTORIES`, `GIT_COMMON_DIR`, `GIT_NAMESPACE`),
  drop `NODE_TEST_CONTEXT`, pin `CARGO_TERM_COLOR=never`. One helper next
  to pb's existing git env scrub (`workspace.ts`).
  **Caveats:** a project legitimately needing `GIT_DIR` in its test fixtures
  is rare; `NODE_OPTIONS` is user-legitimate (memory flags) — keep it
  (withReport already prepends its own for node-test). No config escape
  hatch initially; add if anyone hits it.
  **Proof:** gate fixture with hostile inherited `GIT_DIR` ignored.

---

## SEC — security & state integrity

- [x] **SEC-1 · P1 — Build file tools can write `.git/` (hooks/config)** ✓
  **Done (one bounds list, completed):** every workspace repo's `.git` is
  in `buildBounds.forbidden` — the single list the shell's text rules,
  the sandbox and (via the mirror `.pi/` rule) the file tools read;
  `buildSandbox`'s separate `.git` append deleted. File tools hard-block
  `rel === ".git"` / `.git/…` (covers worktree gitfiles and
  `.git/modules/<sub>/` hooks; a link landing in `.git` resolves to such
  a rel). `planningSandbox` now protects every repo's `.pi/`, not only
  the project's. Verified pre-fix by execution (`cp evil
  .git/hooks/pre-commit` → NO RISK unsandboxed); post-fix the same
  commands are asked (unsandboxed) or refused (file tools, kernel).
  `build.ts:287–312,48–73`. Verified by reading + execution: `write
  .git/hooks/pre-commit` passes the guard (only `.pi/` + locked blocked);
  sandbox covers shell only. Without a sandbox, shell too: `cp evil
  .git/hooks/pre-commit` → NO RISK (verified). Hook fires on the human's
  next plain `git commit` (pb's own uses `--no-verify`). Related: planning
  sandbox protects only project `.pi`, not siblings' (`plan.ts:646–649`).
  **Clean fix:** in the file-tool guard, block `rel === ".git" ||
  rel.startsWith(".git/")` (plus worktree gitdir files); add every
  workspace repo's `.git` to `buildBounds.forbidden`; protect sibling
  `.pi` dirs in `planningSandbox`.
  **Caveats:** legit builder workflows writing `.git` are ~none (hooks are
  human territory — the sandbox already decided this for shell); worktrees
  with `.git` *file* pointers handled by the same block.
  **Proof:** harness write/edit/cp into `.git/hooks/...` and `.git/config`
  refused (file tools blocked, shell asked/blocked).

- [x] **SEC-2 · P1 — Forged `lock-pending.json` gives session-start arbitrary overwrite/delete** ✓
  **Done (derivation design):** `recoverPendingLock` treats the journal
  as evidence only. `files[]` deletes only untracked paths (never
  `.git`/`.pi/`/`node_modules` segments); `states[]` restores only
  `active.json` and `changes/<KEBAB>/{brief.md,lock.json}` cross-checked
  against decoded active/lock, or — revision only — currently locked
  files whose lock hash the restored bytes match, with decoded
  `previous` capped at 1MB. A revision that already committed (tracked
  files already hash to the new lock, or the brief already carries the
  predicted `## Revision N` heading) drops the journal untouched.
  Refusals are skipped, named in the session-start note, and do not keep
  the journal alive. Verified by execution pre-fix (tracked delete +
  arbitrary overwrite on a scratch repo) and post-fix (forged fixture
  refused on all three classes; genuine interrupted-lock and
  halfway-revision recovery tests unchanged green).
  `plan.ts:189–272`, runs at every session start (`index.ts:77`). Verified
  by reading: checks are dead-pid + not-live-session + `locate()` inside a
  repo. With `revision:true`, `states[].previous` base64 overwrites **any**
  workspace file; `files[]` with a known hash deletes any tracked file;
  non-revision restores arbitrary bytes over `.pi/pb` state. A cloned repo
  ships the journal; victim's first pb session start applies it.
  **Clean fix:** don't treat the journal as authoritative for targets or
  bytes. Derive allowable targets from decoded `active.json`/`lock.json`:
  canonical state files (`active.json`, `brief.md`, `lock.json`,
  `gate.json`…) plus currently-locked paths only; for locked files require
  `sha256(previous) === lock hash`; cap `previous` size; delete only
  untracked staged paths (not in `ls-files`). Refuse (and delete) journals
  naming anything else, loudly.
  **Caveats:** recovery must still handle the genuine crash-mid-lock case —
  canonical targets cover every write `Written` performs today (verify by
  enumerating `Written.write`/`track` call sites); revision journals for
  locked files already record hashes — reuse.
  **Proof:** forged-journal fixtures (revision overwrite, tracked-file
  delete, state-file forge) all refused; genuine interrupted-lock recovery
  still passes (existing tests).

- [x] **SEC-3 · P1 — Red check executes writer-written code unsandboxed in the real tree** ✓ by reading
  **Done (scoped to existing machinery, as analysed):** the red check
  materialises a transient gate copy from snapshots taken after the
  writer's files land under the journal, and executes there — formatters
  included (their output crosses back only when every one succeeded,
  before hashes are pinned) — behind `scrubPrefix` with a private HOME
  and `workingSandbox` where the machine has one (`containCommand` in
  gate.ts, applied in `runTests` after report wrapping so runner
  detection/flags/NODE_OPTIONS are unchanged). Verdicts and hashes are
  all that cross back; the real tree receives files only under the
  journal, exactly as before. Verified needed, not over-engineering: a
  writer-steered test previously ran unreviewed with pb's full env in
  the working tree itself; the gate's own env exposure for the project's
  manifest-defined commands is a separate, documented residual.
  `plan.ts:427–479,839`: writer output written to real tree, run with pb's
  full env (`command.ts:54–55`). The writer was contained (scrubbed scratch,
  sandbox); its *output code* is not. Repo content steering the writer
  (prompt injection via source/`AGENTS.md` in its copy) → test that writes
  `~/.bashrc`/reads credentials/exfiltrates at red-check time, before the
  planner sees more than failure output. Breaks "nothing else the writer
  changed leaves the copy" in spirit: the *tests it wrote* leave and execute.
  **Clean fix:** run red check in a private gate-style copy (reuse
  `gate-workspace` materialisation from the current snapshots) with pb_try's
  sandbox + credential scrub; import verdicts/hashes only. The real tree
  receives files only at `pb_lock_confirm` (hashes already pinned).
  **Caveats:** red check must fail on code as built — a copy of the current
  tree is equivalent (writer already proved this in its copy; pb's rerun
  exists to catch copy/real drift, which snapshot-time copying preserves);
  formatters in the copy can't touch the real tree (they currently can —
  fine, they only format the new test files); some tests need real-network
  or absolute paths — sandbox already permits network, absolute-path tests
  against the real repo would break (acceptable: tests must be hermetic;
  gate runs them in a copy anyway).
  **Proof:** writer test that writes outside the tree → red check passes/
  fails on assertion without the outside write landing; env-scrub assertion.

- [x] **SEC-4 · P1 — `commandRisk` wrapper peeling misses executors; elevation/remote see first word only** ✓
  **Done (hybrid design):** elevation is recorded *during* the peel
  (`elevated` threaded through `unwrap`/`peelScript`, since `sudo` peels
  away like any wrapper) and also checked per leaf — `env`/`timeout`/
  `command`/`exec -a` around `sudo` now ask in both modes. Wrappers peel
  by per-wrapper grammar (`WRAPPER_VALUES`: stdbuf/ionice/taskset/flock
  value options; fractional durations for `timeout`/`gtimeout`; `flock`
  lockfile operand skipped and `flock -c` peeled like a shell; `coproc`
  simple and brace forms; `setsid`/`parallel` generic; `command -v/-V`
  peels to nothing). An executor with no grammar wrapping a known-risky
  head fails closed via a speculative peel that flags the leaf `unknown`
  (asked by name; write targets are never judged through it, and benign
  heads like `echo`/`which` are suppressed). Pure write targets behind
  wrappers stay kernel-bounded when sandboxed, by design.
  Verified NO RISK: `env sudo id`, `timeout 5 sudo id`, `command sudo id`,
  `exec curl -X POST -d @f`, `setsid rm -rf /outside`, `flock … rm`,
  `stdbuf -oL rm …`, `gtimeout 5 rm …`, `parallel rm ::: …`, `coproc rm …`
  (incl. sandboxed mode where only non-file risks remain). `shell-rules.ts:196,252–285,655`.
  **Clean fix:** check ELEVATE/remote rules on *every* leaf of the unwrap
  chain (not just `words[0]` pre-peel); teach `unwrap` the common prefixes
  (`exec`, `coproc`, `setsid`, `flock <file>`, `stdbuf`, `ionice`, `taskset`,
  `timeout`/`gtimeout` with duration arg); unknown executor wrapping a known
  risky leaf ⇒ fail closed (ask).
  **Caveats:** each wrapper's arg grammar differs (`flock` takes a lockfile
  operand that must not be read as the command) — table-driven per wrapper
  with tests; over-asking risk on exotic-but-benign prefixes (accept: ask ≫ silent).
  **Proof:** the verified string set above becomes unit tests expecting risk.

- [x] **SEC-5 · P1 — Directory tracking misses `popd`, `builtin cd`, `env --chdir`** ✓
  **Done (one ordered state machine, with SEC-6/7):** the risk loop now
  tracks a directory *stack* — `cd` replaces the top, `pushd` unshifts
  (bare `pushd` swaps), `popd` shifts, unmatched/offset pops go unknown —
  peels `builtin`, and feeds `env --chdir`/`-C` (recorded during the
  peel, innermost wins) through `directoryMovedTo` before that leaf's
  targets are judged. Verified per context: build `env --chdir=/outside`
  and `builtin cd /outside` were true holes (planning flagged two of
  three only by accident, for the wrong reason).
  Verified: `env --chdir=/outside rm secret.txt` NO RISK; `builtin cd
  /outside; rm x.txt` NO RISK; `pushd /tmp; popd; rm f` judged in `/tmp`
  (in planning's temp-writable config: false negative). `shell-rules.ts:201,231–250,663–669`.
  **Clean fix:** track a directory *stack* (pushd/popd symmetric); peel
  `builtin` for `cd/pushd/popd`; feed `env -C/--chdir[=]` values through
  the same `directoryMovedTo` logic as `cd`.
  **Caveats:** `popd` without matching push ⇒ unknown directory (conservative
  ask) — matches existing unknown-cd posture; stack entries like `pushd +1`
  already go unknown (keep).
  **Proof:** verified strings become tests in both writable modes.

- [x] **SEC-6 · P1 — `GIT_*` env injection caught only as leading assignment** ✓
  **Done:** assignments accumulate in order across the whole invocation
  (leading, `env` prefixes via the peel's recorded names, and
  export/declare/local/readonly leaves), and the git-environment rule
  reads the accumulator as of each part — `export GIT_DIR=…; git …` and
  `env GIT_DIR=… git …` ask; an export after git ran does not. The same
  accumulator is SEC-7's re-export tripwire.
  Verified flagged: `GIT_DIR=… git reset --hard`. Verified NO RISK:
  `export GIT_DIR=…; git reset --hard`, `env GIT_DIR=… git reset --hard`.
  `shell-rules.ts:500–516,653`. Impact: redirect git at another repo, or
  install `GIT_SSH_COMMAND`/`GIT_CONFIG_*`/`GIT_ASKPASS` indirectly.
  **Clean fix:** collect assigned names across the whole command — leading
  assignments, `env` prefixes (from `stripWrapper`), and
  `export/declare/local/readonly` (existing `setInCommand` machinery) —
  then apply the git-env rule to the union.
  **Caveats:** `export GIT_DIR` in a *previous* command of the same shell
  invocation is in-command only (each bash call is a fresh shell in Pi —
  cross-call state doesn't persist, so in-command collection suffices).
  **Proof:** verified strings as tests.

- [x] **SEC-7 · P1 — pb_try scrub is prefix-only and incomplete** ✓
  **Done:** env-name matching is case-insensitive (lowercase
  `database_url` dropped); `*CONNECTION_STRING*`, `GNUPGHOME`,
  `LD_PRELOAD`, `DYLD_*` dropped; `DOCKER_CONFIG` neutralised into the
  private home (`AZURE_CONFIG_DIR` was already covered by `AZURE_*`).
  `isScrubbedName` is now the one predicate both `scrub()` and the risk
  loop read. Re-exporting over the prefix (`export HOME=…`, `HOME=… cmd`,
  `env HOME=… cmd`, or any scrubbed name) is a needs-logins ask in
  credentials contexts, via SEC-6's accumulator.
  Verified: `scrubbedEnv` keeps lowercase `database_url`, `CONNECTION_STRING`,
  `GNUPGHOME`, `DOCKER_CONFIG`, `LD_PRELOAD`, `DYLD_INSERT_LIBRARIES`;
  `export HOME=/real-home; …` in the model command silently re-exports over
  the prefix (`try-guard.ts:102–112`, `shell-rules.ts:782–847`). File-backed
  logins then work without the "with my logins" choice.
  **Clean fix:** (a) in try-guard, when the command assigns `HOME` or any
  scrubbed/neutralised name ⇒ treat as needs-logins risk (ask with the
  logins option). (b) Extend drop/neutralise lists: case-insensitive
  matching for credential prefixes (`*_DATABASE_URL`, `*CONNECTION_STRING*`),
  add `GNUPGHOME`, `DOCKER_CONFIG`, `AZURE_CONFIG_DIR` (redirect to private
  home), drop `LD_PRELOAD`/`DYLD_*` in scrubbed commands.
  **Caveats:** `LD_PRELOAD` may be set by the user's own debugging setup —
  dropping it only inside pb_try's scrubbed shell is the safe default;
  assignment-detection reuses SEC-6 machinery.
  **Proof:** verified env set becomes unit tests; `export HOME=…` asks.

- [x] **SEC-8 · P1 — Path-writer coverage gaps: `-t`, extraction, `patch`, nested `xargs`** ✓
  **Done:** `cp`/`mv`/`ln`/`install` target-directory operands judge as
  the write target; extraction (`tar` extract modes incl. old-style,
  `unzip`, `7z x/e`, `cpio -i`, `patch` operands-or-cwd, `git apply`)
  judges as a write to its destination through the same landing logic —
  allowed extracting into the build's own tree (the gate judges),
  asked in planning. `viaXargs` is recorded during the peel (mirroring
  `elevated`), so `env xargs rm` asks like direct `xargs rm`, kernel-
  bounded when sandboxed.
  Verified NO RISK (non-sandbox): `cp -t /outside a`, `cp
  --target-directory=/outside a`, `tar -xf evil.tar`, `unzip -o evil.zip`,
  `patch -p1 < evil.diff`, `echo x | env xargs rm` (direct `xargs rm` *is*
  asked). `shell-rules.ts:383,412–416,683–701`. A tarball can restore
  `.git/hooks/...` (see SEC-1) or `../` paths; planning's post-command
  measurement can't see `.git` changes.
  **Clean fix:** `cp/mv/ln/install`: `-t`/`--target-directory[=]` operand is
  the write target. Treat extraction modes of `tar` (`x` flag / `--extract`),
  `unzip`, `7z x`, `cpio -i`, and `patch`/`git apply` operands/stdin as
  writes to cwd (judge cwd + `-d`/`--directory` targets). xargs check:
  inspect the whole unwrap chain, not `words[0]`.
  **Caveats:** extraction-to-cwd is inside writable roots in build/planning
  (sandboxed: kernel's problem; unsandboxed planning: cwd is the repo —
  extraction there writes repo files: judge as repo write, which planning
  forbids only outside temp… detection should flag extraction when cwd is
  a workspace repo in *planning* (writes project files) but allow in build
  (writes change files — gate judges). Per-context writable sets already
  encode this; feed extraction as a write to cwd through the same path.
  **Proof:** verified strings as tests per context.

- [ ] **SEC-9 · P2 — Mechanical-weakening counts are lexical; dialog figure over-claims** ✓
  `referee.ts:33–38`, `build.ts:692–695`. Verified: padding
  `// expect(2) expect(3)` + `if(false){expect(4)}` takes assertion count
  1→4, defeating the never-reaches-referee hard gate; weaker proposal can
  reach the referee, and the human dialog's pb-owned line claims "every
  case and assertion kept" from the same count.
  **Clean fix:** GATE-9's comment/string stripping shared by all counters;
  dialog wording → "every case and assertion kept (counted: N→M)" only when
  counts are post-strip; keep referee as backstop (it reads the diff).
  **Caveats:** heuristic stripping (GATE-9 caveats); a determined builder
  can still pad with dead *code* — referee + follow-up review are the
  backstop, documented known-gap class.
  **Proof:** padding fixtures (verified today) no longer offset removals.

- [ ] **SEC-10 · P2 — `/pb:commit`: stale snapshot, no live-owner guard, unconditional `clearActive`** ✓ by reading
  `commit.ts:59,76–103,115–121`. Offer from snapshot → long editor →
  `git add` on current bytes (human approved paths, not bytes). No
  `liveElsewhere` check. Failed `snapshot()` ⇒ repo's files `[]` ⇒
  `clearActive` still runs, deleting a *newer* `active.json` from another
  tab. Filename with `\n- other/path` re-injects a deleted file line
  (`commit.ts:22–46`).
  **Clean fix:** require no live owner elsewhere; re-snapshot after the
  editor and abort on any drift from the offered snapshot; failed
  snapshot = hard stop (not empty list); clear active only if
  `readActive` still equals the captured {name, build, pid, since};
  reject/escape offered paths containing `\n`/`\r` at offer time.
  **Caveats:** re-snapshot cost is one `snapshot()` per repo (already the
  pattern elsewhere); aborting on drift may annoy when user edits during
  the dialog — message explains, rerun is one command.
  **Proof:** harness: file changed during editor ⇒ refuse; second-tab
  active preserved; newline filename never re-added.

- [ ] **SEC-11 · P2 — `/pb:undo`: stale plan, no owner check, symlinked restore paths, stale verdicts** ✓ by reading
  `undo.ts:19–41`, `workspace.ts:508–524`. Plan from snapshot, confirm,
  restore with pre-dialog `current`; another live build keeps editing;
  `restoreTo` rm/checkout by relative path without landing check
  (planted symlinked dir redirects outside); gate/review state not
  invalidated (verdict survives the revert).
  **Clean fix:** block when `liveElsewhere`; recompute plan/current after
  confirmation, abort on drift; per-file `realLanding` must stay in repo
  before delete/write (reuse `locate`/`realLanding`); on undo-to-base (or
  any undo) clear/invalidate `gate.last`+review state so `whereNow`
  re-derives honestly.
  **Caveats:** invalidation loses the "last green" pointer undo-to-green
  itself uses — capture target before clearing, clear after restore;
  landing check per file is O(files) realpaths (fine).
  **Proof:** symlinked-dir + concurrent-edit fixtures.

- [ ] **SEC-12 · P2 — Lock/revision confirmation TOCTOU** ✓ by reading
  `plan.ts:871–892`, `applyRevision:524–563`. Checks (`changed()`, drift)
  run *before* the human dialog; hashes then taken from current bytes —
  a daemon/editor can swap staged tests during the dialog; un-red-checked
  bytes lock. (In default `lock:"auto"` there's no dialog, window shrinks
  but the principle stands for the applyRevision dialogs, which always show.)
  **Clean fix:** repeat `changed()` + tree-drift checks immediately before
  `writeLock`/hashing, after any dialog; refuse if moved.
  **Caveats:** none material — two extra treeIds on a rare path.
  **Proof:** harness mutates staged file during confirm dialog ⇒ refused.

- [ ] **SEC-13 · P2 — State directory trusted; predictable temp names**
  `change.ts:181–203,348–352,614–617` (verified by reading): no
  symlink/ownership checks on `.pi/pb/changes/<name>` levels (contrast
  `gate-workspace.ts` temp-root rigour). Cloned repo ships `.pi/pb` →
  symlink elsewhere: all state writes/reads + SEC-2's journal redirect
  through it. `writeJson` temp `${file}.${pid}.tmp` opened without
  `O_EXCL` — pre-planted symlink followed.
  **Clean fix:** before persisting, lstat each level (`.pi`, `pb`,
  `changes`, change dir): must be real dir, not symlink, owned by current
  uid, not group/world-writable; refuse loudly otherwise. Temps:
  `O_EXCL` + random suffix (pattern exists in gate-workspace leases).
  **Caveats:** shared-dir setups (group-writable project dirs) — `.pi/pb`
  is pb-created 0700-ish by mkdir default umask… check current modes;
  refusal message must tell the human how to recover (remove the link).
  **Proof:** symlinked `.pi/pb` fixture ⇒ pb refuses to write state.

- [ ] **SEC-14 · P2 — pb_try file-tool credential reads bypass asks** ✓ by reading
  `try-guard.ts:52,87–95`: own `CREDENTIAL_FILE` regex lacks `.env`
  (shell rule at `shell-rules.ts:452` has it); reads questioned only on
  regex match — trier can read the real repo's git-ignored `.env`
  (excluded from its copy) or other home files silently; contents return
  to the calling session via the answer.
  **Clean fix:** one shared credential-path rule (export from shell-rules);
  better: question any read/edit/write whose landing is outside the
  scratch-copy roots (mirror the write rule) — reads of the *host* pip
  packages etc. inside copy are already linked in.
  **Caveats:** trier legitimately reads linked `node_modules` (inside copy
  roots via `tryWritableRoots`? node_modules is a symlink into real tree —
  `realLanding` resolves outside… apply the outside-question only to
  *credential-shaped* or non-copy, non-install landings; installs stay
  readable (they're the project's deps). Keep the credential regex as the
  fast path, outside-copy as the general rule with install exemption.
  **Proof:** trier reads real `.env` ⇒ dialog/refusal.

- [ ] **SEC-15 · P2 — Partial fixture grants recorded refused but already rewritten** ✓ by reading
  `build.ts:823–855`: targets written one by one; a later target
  missing/hash-mismatch ⇒ earlier writes + hash updates persist while the
  request is marked refused. Lock ends with source/copy inconsistent
  (gate catches at fixture check — fail-safe verdict, messy state).
  **Clean fix:** preflight all targets (exists, `modelPath`, hash matches
  lock) before writing any; on failure write none (or journal+rollback
  like `Written`).
  **Caveats:** preflight→write window is microseconds in-process; rollback
  only needed if a write throws mid-loop (disk error) — preflight covers
  the realistic cases.
  **Proof:** fixture grant with one target tampered ⇒ nothing written.

- [ ] **SEC-16 · P2 — Fresh-run read restrictions are prompt-only (reviewer/referee)**
  `runner.ts:154–165`, `referee.ts:88`: reviewer/referee run in real cwd
  with read tools and no pb guard; builder-authored text can steer them to
  absolute credential reads, encoded into bounded but persisted `why`/
  finding text in `lock.json`/`findings.json`.
  **Clean fix:** load a small read-guard extension (try-guard sibling) into
  reviewer/referee runs: block credential paths and landings outside
  workspace roots (no UI in fresh runs ⇒ block, don't ask). Fail-closed
  settings like try-guard's.
  **Caveats:** reviewer may legitimately read lock-repo siblings —
  `workspaceSiblings` includes lock repos, reuse `locate()`; guard adds a
  `-e` file to two more spawns (same pattern as review-tools).
  **Proof:** reviewer prompt-injected to read `~/.ssh/id_rsa` ⇒ blocked.

- [ ] **SEC-17 · P2 — Session-scoped authorisations are replayable**
  `session.ts:111–130`, `plan.ts:781,858–866`, `shell-rules.ts:728–745`:
  `lockRequests` (human's `/pb:build` — the *only* lock authorisation) is
  never consumed by `pb_lock` nor rechecked by `pb_lock_confirm`; one press
  authorises a lock arbitrarily later. `Decisions` caches approvals
  (later runs identical command *outside* sandbox) for the whole session
  regardless of changed files/env.
  **Clean fix:** consume the lock token at `pb_lock_confirm` (not at
  `pb_lock` — retries after red-check failures are legitimate and already
  instructed "call pb_lock again"); confirm requires the token and deletes
  it. For `Decisions`: one-shot (no cache) for ELEVATE/REMOTE/INSTALL
  kinds; keep session cache for file-write approvals.
  **Caveats:** confirm-consume leaves the window between `/pb:build` and
  confirm (includes planner retries — intended); install re-asks may annoy
  if a build legitimately installs repeatedly — those already ask per
  distinct command today.
  **Proof:** second lock after confirm without new `/pb:build` refused;
  sudo approval not reused.

- [ ] **SEC-18 · P3 — Hardlink alias bypasses locked-path guard**
  `build.ts:290–305`, `shell-rules.ts:415,687` (by reading): guards compare
  shown paths. `ln <locked> alias` (shell judges last operand = alias,
  in-repo ⇒ allowed) then file-write the alias mutates the locked inode.
  Gate re-hash catches the verdict, but the contract file changed outside
  a grant (human must restore).
  **Clean fix:** for file-tool writes, compare `(dev, ino)` of the target
  against locked files' inodes; treat shell `ln` whose *source* is locked
  as a locked-file write (ask/block).
  **Caveats:** inode read per write is one stat (cheap); legitimate grant
  flow replaces files via rename (new inode) — guard reads current
  inodes each call, so grants keep working.
  **Proof:** hardlink-alias fixture blocked.

- [ ] **SEC-19 · P3 — `/pb:build` session-creation race**
  `build.ts:201,249–266`: `liveElsewhere` checked at handler start;
  ownership written inside `newSession` callback rechecking only
  `current.name`. Two concurrent `/pb:build`s both send builder prompts;
  loser session holds build instructions but no pb guards (`tool_call`
  early-returns without role, `:274`).
  **Clean fix:** capture expected active record {name, build, pid, since}
  at handler time; in callback require it unchanged before writing
  ownership or sending the prompt; else notify and abort the prompt.
  **Caveats:** `newSession` callback timing vs another process's write —
  compare-and-swap semantics don't exist on files; the check narrows the
  window to nil for practical purposes (same pattern as authority minting).
  **Proof:** concurrent-build harness fixture (two tabs simulated).

- [ ] **SEC-20 · P3 — Runner: dialog waits unbounded; stdout/stderr uncapped**
  `runner.ts:219–231,319–349,358–366`: while a dialog is open, both
  wall-clock and idle timers are suppressed — an unanswered relayed
  question hangs the run indefinitely (human walked away). `buf`/`stderr`
  accumulate without cap — flooding child OOMs parent Pi.
  **Clean fix:** max dialog wait (e.g. 10 min ⇒ cancelled response);
  keep only bounded tail of stderr (64k) and drop/resync stdout lines
  over a cap (4MB) with a marker record skipped by the parser (parse
  failures already tolerated).
  **Caveats:** human legitimately away >10min gets a refusal, not a hang —
  acceptable (trier re-ask is cheap); Pi JSON events can be large single
  lines (tool results) — 4MB cap is far above observed events.
  **Proof:** mock-pi dialog-never-answered run ends; flood-stream test.

---

## HARD — hardening, tests, DX

- [ ] **HARD-1 · P2 — `acceptance/*.mjs` scenarios are orphaned (not run by check/CI)** ✓
  8 security scenario scripts from dogfooded changes (build-guard parity,
  dotdot/link, tilde, weakening-imports…). Verified: they pass standalone
  (`node acceptance/build-guard-refuses-at-locked-path.mjs` OK), but
  `npm test` globs `test/*.test.mts` only and CI never references them.
  Regressions there would ship silently.
  **Clean fix:** add `test/acceptance-scenarios.test.mts` that spawns each
  `acceptance/*.mjs` as a subprocess (portable, isolated) and asserts
  exit 0 — picked up by the existing glob + CI matrix automatically.
  **Caveats:** adds wall time to the 98s suite (measure; scenarios create
  temp repos — run with concurrency the test runner already provides
  across files, sequential within); decide long-term: keep as locked-test
  artefacts or migrate into harness tests (subprocess wrapper is the
  low-churn path).
  **Proof:** break a guard ⇒ scenario test red (the pb rule: a test proves
  a fix only if it fails without it).

- [ ] **HARD-2 · P3 — Config `thinking` accepts any word** ✓
  `config.ts:100–102`: regex `[\w./:-]{1,200}` passes `thinking:"banana"`;
  `--thinking banana` reaches Pi (planner cast at `plan.ts:56`).
  **Clean fix:** validate against Pi's levels
  (`minimal|low|medium|high|xhigh|max`); unknown ⇒ existing note + ignore
  (fallback {}), never error.
  **Caveats:** Pi may add levels within `^1.7.0` — unknown-to-pb future
  level would be ignored with a note (safe direction); keep list in one place.
  **Proof:** config unit tests.

- [ ] **HARD-3 · P3 — Session transcripts never pruned**
  `research.ts:265`, per-change `sessions/` (reviewer/writer/referee):
  every fresh run saved forever; reviewer transcripts embed full diffs.
  **Clean fix:** sweep at session start beside `removeStaleGateWorkspaces`:
  keep newest N (say 20) per role/change and/or older than 30 days; never
  delete the active change's.
  **Caveats:** transcripts are debugging evidence — retention generous by
  default; sweep is best-effort try/catch like the gate sweep.
  **Proof:** seeded old session files pruned, recent kept.

- [ ] **HARD-4 · P3 — Repeated synchronous probes in hot paths**
  `darwinCacheDir()` spawns `getconf` on every `workingSandbox` call
  (`sandbox.ts:22–26,44`); planning measures `treeId` (git add + write-tree)
  before *and* after **every** bash call (`plan.ts:708–711,736,748`), even
  `git log`. Latency per builder/planner tool call, not tokens — but adds
  up over hundreds of calls.
  **Clean fix:** memoise `getconf` result per process (keep per-call
  existence checks); skip planning measurement when the command provably
  can't write, reusing shell-rules' writer detection (same rule, one
  source) — measured only for writers/redirects/git-write verbs.
  **Caveats:** cache-dir existence can change mid-session (memoise only the
  getconf *value*, not the filtered list); skipping measurement is safe
  only if the writer detection is the same code `commandRisk` uses —
  export a `mayWrite(command)` from shell-rules rather than a second list.
  **Proof:** counter-based test: read-only command ⇒ zero treeIds.

- [ ] **HARD-5 · P3 — Real-Pi contract smoke test missing**
  `test/mock-pi.mjs` is hand-written to pb's expectations (RPC shapes
  verified against Pi 1.7 docs today), so protocol drift passes CI.
  `runner.ts` (469 lines) hand-parses Pi's JSON/RPC streams.
  **Clean fix:** CI smoke (nightly or per-PR on one Node): spawn the real
  `pi` from devDependencies in `--mode rpc`, load pb (`-e
  ./extensions/pb/index.ts`), send `get_state`, assert shape; optionally a
  full fresh run against a localhost stub provider (`models.json` custom
  provider) asserting events/exit. Handshake-only first.
  **Caveats:** stub-provider full run is more machinery (localhost server in
  test); handshake version needs no API key and catches load/RPC breakage.
  In-process SDK sessions (`createAgentSession`, Pi 1.7) remain the
  long-term alternative to subprocess+RPC — defer: measure spawn cost;
  isolation loss for shell roles argues subprocess stays for trier/writer.
  **Proof:** smoke fails when mock shapes are deliberately drifted.

- [ ] **HARD-6 · P3 — UX: command argument completions, session names**
  `/pb:build fix 2 and 3` by id is a headline flow but undiscoverable and
  typo-prone; build sessions in the selector are anonymous.
  **Clean fix:** `getArgumentCompletions` on `build` (open finding ids +
  `--here`), `plan` (`off`, `--new`), `undo` (`base`); `pi.setSessionName`
  for build/fix-pass sessions (`pb · <change> · build/fix`).
  **Caveats:** `getArgumentCompletions(argumentPrefix)` receives no `ctx` —
  capture last-known cwd at `session_start` in module state; completions
  are best-effort (null on any doubt).
  **Proof:** completions fixture from a change with open findings P2s.

---

## Pi 1.8 leverage (surveyed 2026-12, not yet scheduled)

Upgraded devDependencies to Pi 1.8.0 (peer `^1.7.0` unchanged — it already
admits 1.8; raise the floor only when a 1.8-only API is adopted). API diff
1.7→1.8 is small; the leverage candidates:

- **`pi.appendUsage(record)` (new in 1.8)** — record a fresh run's usage
  (`{kind, provider, model, usage, note}`) into the caller's session;
  footer cost + `/session` stats count it. Direct fit for COST-9: runner
  already collects tokens+cost per fresh run (`RunResult`), callers know
  provider/model. Caveat: absent in 1.7 — guard (`pi.appendUsage?.(...)`)
  or raise peer floor to `^1.8.0`.
- **`ctx.modelRegistry.classify()` decision models (API since 1.6.1;
  catalog expanded in 1.8)** — structured choice/score/bool questions with
  probabilities, never rejects. Best pb fit: referee pre-triage
  (repair-vs-contract bool per request; confident answers skip the LLM
  referee run, uncertain fall back to it). Caveats: availability depends on
  the user's providers (OpenCode Go/Zen, Baseten, Copilot, Radius…);
  `mechanicallyWeakens` stays the hard gate; a misclassified "repair" grant
  is the risk — confidence threshold required.
- **Breaking changes in 1.8 that do not touch pb:** `getShellConfig()`
  Windows env transport (pb doesn't call it), `SessionManager.open`
  default-dir semantics (pb never calls `open()`), OpenRouter image API
  rename. Verified by grep + 365-test suite on 1.8 types.
- **Passive gains already banked by the bump:** provider retry fixes
  (MALFORMED_RESPONSE, Bedrock throttling, upstream SSE), Codex WebSocket
  no longer resending full history, skill memory fix, minimatch/cross-spawn
  security updates.
- **Not in 1.8.0** (in Pi's Unreleased changelog — ignore until shipped):
  `getAllTools()` outputSchema, codemode `api()` lookup, shorter codemode
  description.

## Suggested batches (pick by ID)

**Batch 1 — quick wins, low risk (do first):**
COST-1, COST-2, GATE-1, GATE-6, GATE-8, SEC-1, HARD-1, HARD-2.
Mostly flags/lists/regexes with crisp regression tests; COST-1 is the
largest token saving in the whole list.

**Batch 2 — security invariants:**
SEC-2, SEC-3, SEC-4, SEC-5, SEC-6, SEC-7, SEC-8, SEC-13.
The shell-rules items (4–8) share the unwrap/assignment machinery — one
themed pass with the verified bypass corpus as tests.

**Batch 3 — gate honesty:**
GATE-2, GATE-3, GATE-4, GATE-5, GATE-7, GATE-9, GATE-11, GATE-12,
GATE-15, GATE-23.
GATE-2/3 close the false-green class; GATE-4 is a hang fix.

**Batch 4 — cost tuning, telemetry-led:**
COST-9 first (measure), then COST-3, COST-4, COST-5, COST-6, COST-7,
COST-8. COST-10/11/12/13 after data shows they matter.

**Batch 5 — hardening sweep:**
SEC-9…SEC-20, GATE-10, GATE-13, GATE-14, GATE-16…GATE-22, HARD-3…HARD-6,
COST-12/13 refinements.

## Cross-cutting notes

- Several fixes share machinery: GATE-1+GATE-6 (script/runner resolution),
  GATE-9+SEC-9 (comment/string stripping), SEC-4+SEC-6+SEC-7 (unwrap chain
  + assignment collection), SEC-13+GATE-20 (lstat discipline). Do those
  clusters together.
- Peer range is `^1.7.0`; COST-1/COST-2/COST-12 and HARD-5 assume Pi 1.7
  flag/event semantics (verified in the installed dist). Re-verify on bump.
- Per pb's own rule, every fix above should land with a test that fails
  without it — most items already name the fixture (several are verified
  repros today).
