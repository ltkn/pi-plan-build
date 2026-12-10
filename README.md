# pi-plan-build

**Plan → lock → build → review for the [Pi coding agent](https://pi.dev).**

## Introduction

An AI coding agent writes code fast, but left to itself it calls its own work done, writes tests that test
little, and reviews its work in the same frame of mind that produced it. pb (pi-plan-build) puts a program
between the agent and "done":

1. **Plan together.** You and Pi agree on what to build. Nothing in the project changes yet.
2. **Lock it.** When you are happy with the plan, `/pb:build` ends planning — nothing you say in the
   conversation does, so answering a question never starts a build. The planner writes a short brief and one
   line per behaviour to prove, an abuse case among them; a fresh test writer, which sees only those, writes 3–8
   acceptance tests that drive the real entry point — in the project's own test framework (JUnit with Maven or
   Gradle, Rust integration tests, vitest, Jest, Node's runner, pytest), or as standalone Node scripts where pb
   can't read the runner's report. Test code never fills the planning conversation, and a behaviour the brief
   can't carry shows up now, not in the build. pb runs each test and shows the planner why it fails, then locks
   them: the build can't change them, and the gate proves them from your own suite's report.
3. **Build in a fresh session.** The builder knows only the brief and the tests. When it says done, pb runs
   the gate itself (format, build, the locked tests, the suite, lint, analyzers, test weakening, hygiene) and
   sends every failure back at once. Those commands run in a private copy of the change, never in your working
   tree, and the change keeps that copy between runs: the second gate starts from the first one's build output,
   so an incremental build stays incremental. What stays warm between runs is what the project's tracked
   `.gitignore` files ignore: a folder that ignores itself with a `.gitignore` of its own (a tool's cache, a
   virtualenv) is cleared before every run — list it in the project's `.gitignore` to keep it warm.
4. **Attack it.** When the gate is green, a fresh, read-only reviewer that never saw the build looks for what
   the tests don't show: an abuse case, a race, a weak test, a behaviour no test would notice breaking. Its
   P0/P1 findings become a fix pass in a fresh session — the brief, the findings and the change already in the
   tree, not the build's long history — ten at most, most severe first, and the builder adds a regression test
   with each fix, then calls it done again.
5. **Check the fixes.** The next green gate earns a *follow-up review*: a second fresh reviewer reads the fix
   diff and says, finding by finding, whether it is actually fixed, and reports anything the fixes broke. A
   fix counts on that answer, never on the builder's word. While each pass leaves fewer open P0/P1 findings than
   it started with, pb sends the next pass itself; a pass that makes no progress means `CHANGES NEEDED` and the
   build pauses for you: `/pb:build your direction` sends one more pass. A review counts only when its report
   reaches pb and every entry of it reads — a reviewer that says nothing pb can read leaves `NO VERDICT` and the change still owes that
   review, so nothing passes on a review that never happened.
6. **Commit.** You see the files and the message; pb commits only after you confirm.

You plan and you commit. Nothing in between waits for you, except a command that would write beyond this
machine or use your logins (pb asks first), a request to change what a locked test checks (a repair to how it
runs is judged by a fresh referee and named in the report), or a build that stopped making progress: red gates
that get no further, or a fix pass that closes nothing. A build that keeps getting further never stops for you.

## Install

```bash
pi install git:github.com/ltkn/pi-plan-build@v2.0.0   # a tagged release
pi install /path/to/pi-plan-build                     # a local checkout, loaded in place
```

Add `.pi/` to your `.gitignore`. pb keeps its run state there. v1 stays installable at `@v1.44.0`.

## The flow

```
/pb:plan let admins cancel a pending order   plan together, as long as you like: nothing is locked or built yet
/pb:build                                    when you're happy: the planner locks the tests (each shown failing), then the build starts
/pb:status                                   where it stands, and what's next
/pb:build keep the public API                after CHANGES NEEDED: one more pass at what's open, your words included
/pb:build fix 2 and 3                        a P2 is yours to send: name it by its id
/pb:plan the fallback shouldn't ping anyone  rethink part of the change: its plan reopens, then /pb:build records the decision and fixes it
/pb:commit                                   when the report says so
```

**Rethinking part of a built change.** A review finding, or anything else about the result, sometimes needs a
discussion before a fix. `/pb:plan <what bothers you>` on a locked change reopens its plan in a fresh session: the
planner sees the brief, the locked tests, what the build changed and the review's open findings, and works as in
planning (it reads, explores and runs experiments, and changes no file). When you're happy, `/pb:build` there has it
record the revision: the decisions are added to the brief as "Revision N", new acceptance tests are written and shown
failing as at the lock, and a change to an existing locked test is shown to you as a diff to grant or refuse. Then
a fix pass builds it in a fresh session, and the follow-up review judges it against the revised brief.

For a change you make with plain Pi: `/pb:check` runs the gate on it, `/pb:review <what it should do>`
attacks it.

## Commands

| Command | What it does |
|---|---|
| `/pb:plan <what>` | plan a change; the workspace stays untouched until the plan is locked. On a locked change it reopens that change's plan instead (`--new <what>` starts a different change) |
| `/pb:plan off` | leave planning before the lock: plain Pi again, with the conversation kept; a bare `/pb:plan` plans on from there. While revising, it drops the revision |
| `/pb:build [direction]` | while planning: end it, lock the tests and build, your words going to the planner and the builder; then: build the locked change in a fresh session (`--here`: in this one); with findings open it sends the builder one more pass, and your words after the flags direct that pass |
| `/pb:check` | run the gate now, on the change or on any uncommitted change |
| `/pb:review [intent]` | the adversarial review, of the change or of any uncommitted change |
| `/pb:undo [base]` | the change's files back to the last green gate (`base`: to before the build) |
| `/pb:commit` | commit the change, per repository, after you confirm in an editor |
| `/pb:status` | where the change stands, and what's next |

pb keeps you current without asking: one line under Pi's prompt says `pb · <change> · <state> · next: <command>`,
and the terminal title carries the change and its state. It refreshes at session start, after every pb command and
pb tool, and at the end of every turn, so it shows the phase pb is actually in — planning, building, paused for
you, fixing what the review found, PASS. **alt+n** puts that next command into the editor, so Enter runs it; where
the next step isn't a single command, it tells you the step instead. `/pb:status` and pb's final report give the
same next step with one short example of what to type.

In any session, two tools answer questions from a fresh context, so the session that asked stays lean:
**`pb_explore`** reads the code (no shell), **`pb_try`** runs code to settle a question: it writes and runs
scripts in a scratch copy of the workspace with your installed dependencies linked in, its shell has no
credentials, and it asks you before a write beyond this machine, a command using your logins (a read-only
production query included), an install, or a change outside the copy. On macOS (`sandbox-exec`) and on Linux
with `bwrap`, what it runs unasked is also sandboxed: it can't write outside the copy and the temp directories. Both are bounded by work, not time: a run gets `maxResearchSteps` tool calls, and is
stopped earlier only when it shows no sign of life for 10 minutes (a hung model server). A slow local model that
keeps working is never cut off.

## Changes across repositories

A change can span the project and the git repositories beside it (a backend and its frontend). Tell pb which
of those neighbours are yours: `"workspace": ["../web"]` in the config, or the `repos` of the lock, and
acceptance tests or a contract fixture in either names one just as well. Only a named repository is measured
— a checkout of something else in the same folder can't turn a gate red, and nothing outside it is copied for
`pb_try`. Each repository of the change runs its own gate, the review sees one diff, undo and commit cover them
all, and a repository the builder starts editing cannot join the change silently: the human adds it. For the
contract between them, the lock can hold a **contract fixture**: one file in the repository that provides it (an
API response, say) and an identical copy in each one that consumes it. The provider's test asserts its real
response matches; the consumer's tests use the copy. A field renamed on one side then fails the gate, even
though each side's own tests pass.

## Configuration

`.pi/pb/config.json`. pb names any key it doesn't know instead of ignoring it.

| Key | Default | Meaning |
|---|---|---|
| `commands` | `{}` | per repository (`"."`, `"../web"`): `format`, `build`, `test`, `lint` (`"auto"` detects, `null` disables, else the command) and `analyzers` (`"auto"` or a list) |
| `workspace` | `[]` | the sibling repositories (`"../web"`) pb measures as part of the workspace; an entry that isn't a repository beside the project is named and dropped |
| `lock` | `"auto"` | `"confirm"` shows the tests for approval before the build |
| `notify` | `true` | ping the terminal (or ring the bell) when pb asks you a question; `false` leaves you to notice the dialog |
| `maxAttempts` | 3 | red gates in a row that get no further before the build pauses (one that reaches later checks or has fewer problems is progress) |
| `commandTimeoutSec` · `gateTimeoutSec` | 1800 · 1800 | one shell command, one gate command (0 = no limit) |
| `maxResearchSteps` | 40 | the tool calls one `pb_explore` or `pb_try` run may make; at the limit it answers with what it has |
| `maxReviewSteps` | 60 | the most tool calls one review may make: a review's budget scales with its subject up to this (a full review per file read and per file whose diff was cut, a follow-up per finding checked); when they run out pb tells the reviewer to report, then stops it |
| `exploreTimeoutSec` · `tryTimeoutSec` | 0 · 3600 | a wall clock on one `pb_explore` / `pb_try` run, covering the scratch copy (0 = none) |
| `reviewer` · `planner` · `explorer` | `{}` | `{ "model": "provider/id", "thinking": "high" }` per role (`explorer`: `pb_explore` and `pb_try`) |
| `extra` | `{}` | your own instructions per role: `plan`, `build`, `review` |

pb never installs a tool. An analyzer the project doesn't have (ShellCheck, Semgrep with the project's own
rules, bandit) reads as "not configured", never as a pass. A key pb stopped using (`autoFix`, `maxProbes`) is
named as retired, not treated as an error.

## Development

```bash
npm install
npm run check        # typecheck + tests against a simulated Pi (no model needed)
pi -e ./             # run Pi with this working copy loaded
```

`PI_PB_PI_COMMAND` overrides the `pi` executable for fresh runs (the tests use `test/mock-pi.mjs`).
[`docs/v2-plan.md`](docs/v2-plan.md) is the design and why, [`docs/v3-plan.md`](docs/v3-plan.md) the review
loop's final shape, and [`CHANGELOG.md`](CHANGELOG.md) what changed.

## License

MIT
