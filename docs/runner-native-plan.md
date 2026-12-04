# Locked tests in the project's own framework: plan

Status: implemented. Beyond the plan: cargo is read from its own output (stable Rust writes no report), and Node's built-in runner gets its JUnit reporter through `NODE_OPTIONS`, since Node reads reporter flags only before the files a package script already names.

## Why

A locked acceptance test is a standalone `node <file>` script, whatever language the project is in. Its exit status
is the proof that the contract ran, and that is the only reason for the form. Measured on a real Java change
(`ark-ai`, bot-reply-mover, 2026-12-04):

- **The planner wrote Node scripts that compile and run Java probes** (`spawnSync("javac", …)`, a hand-built
  classpath), at about 24 output tokens a second. Four tests, several KB each, resent whole on every refused lock.
- **Two of the four were red because of that machinery, not the missing behaviour:** a classpath without
  `target/classes`, a NUL byte in a spawned argument. They could never pass; the build spent about 30 minutes on
  lock-change requests.
- **They are worth nothing after the commit.** Maven never runs them, so they are not regression tests; they only
  clutter `git status`. The coverage that lasts came from the builder's own JUnit tests.

The guarantee the lock buys — the builder can't redefine "done" — is real. The form is the cost.

## The idea

**Where pb can read the project runner's report, a locked test is a test in the project's own framework,** proven
by that report: a JUnit class in a Maven or Gradle project, a vitest file, a pytest file. It lives where the
project's tests live, the project's suite runs it, and it is committed with the change as a regression test.
`node <file>` stays for every repository without a runner pb can read (Cargo, Go, a bare `npm test`).

## The proof

AGENTS.md records why this wasn't done: a framework runner treats a path as a filter that project config can
deselect, so an ignored or filtered test looks like a passing one, and a report is a file the project can write.
The proof below answers the first; the second is stated as what it is.

At the gate, for each locked runner-native file, the **project's own test command** (`stack.test`, the one the gate
already runs) must report, attributed to that file:

1. **at least as many passed test cases as the file declares**, counted at lock time with the one test-case rule
   pb already has (`TEST_CASE`, diff-checks.ts) and stored in the lock;
2. **no failed and no skipped case** for it.

A test the project's config deselects, a `@Disabled` the builder can't add (the file is hashed) but a tag filter
could apply, an exclusion in `pom.xml` — each leaves the file's cases missing or skipped in the report, and the
gate is red: *"the project's test command did not run every case of <file>: a locked test must run in the
project's own suite"*. The proof comes from the full suite, not from a filtered run pb builds, so it also proves
the contract runs in the project's normal build — which is what makes it a regression test.

Attribution is by what the runner records, never by a name the test chose:

| runner | report pb already reads | a case belongs to the file when |
|---|---|---|
| Maven Surefire / Gradle (JUnit 4/5, Kotlin) | JUnit XML in `surefire-reports` / `test-results` | `classname` is the class the file's path declares (`src/test/java/a/b/C.java` → `a.b.C`, nested classes `a.b.C$Inner`) |
| pytest | `--junitxml` to a private file | `file` attribute is the locked path |
| vitest | JSON reporter to a private file | the result's `name` is the locked path (already the rule for `files`) |

`TestReport` gains per-case attribution (`file` or `classname` on each passed and failed case) instead of the flat
name list; the parsers already see both.

**What this does not prove**, stated in AGENTS.md's known gaps as for `node <file>` today: code under test runs in
the same process as the test, so a builder set on cheating could intercept assertions (a JUnit extension registered
by autodetection, a patched `node:assert` today), or write a report file during the run. pb defends against a
builder that cuts corners — skips, disables, filters, edits the test — not one that forges evidence; the report is
read from pb's private copy with the existing marker-time rule, so a report planted in the real tree is not read.

## The lock

- **Which form a test takes comes from its path and its repository, decided once at lock time and stored:**
  `lock.tests[i].runner` is `"node"`, `"junit"`, `"pytest"` or `"vitest"`, plus `cases` (the declared count) for
  the runner-native ones. A test path the project's runner would collect (`isTestPath`, today refused) is
  runner-native when the repository's test command is one pb reads a report from (`expectsReport`), and refused
  with a reason when it isn't ("this repository's tests can't be proven from a report: write the test as a
  standalone Node script, acceptance/<behaviour>.mjs"). Any other path is `node`, as now.
- **The red check runs only the locked tests**, with a filter pb renders from the validated path, never from model
  text: `mvn -B -q test -Dtest=<class> -Dsurefire.failIfNoSpecifiedTests=false`, `gradle test --tests <class>`,
  `npx vitest run <file>`, `pytest <file>`; each class and file name checked against a strict pattern before it is
  rendered. A test that doesn't compile because the code it calls doesn't exist yet is red as intended: the
  planner reads the compiler's message in the red check (pb_lock's evidence) and confirms or fixes it.
- **Declared cases:** a runner-native file declaring no test case is refused ("no test case pb can count").
- Existing locks have no `runner` field and stay `node`: nothing to migrate.

## The gate

- `node` tests: unchanged, one `node <file>` each.
- Runner-native tests: no extra run. After `stack.test`, the gate checks the report for each locked runner-native
  file in that repository (the proof above) and records a `locked tests` check per file with the same failure
  wording the builder already reads (`failureLines` of that file's cases, or the missing-case message).
- The locked bytes are still written read-only into the gate's copy and re-hashed after every command.

## The build and the commit

- The builder's guard already refuses edits to any locked path; nothing changes there. Its prompt lists
  runner-native tests by their run command (`mvn test -Dtest=…`) so the builder runs one the way the gate will.
- `/pb:commit` offers runner-native locked tests like any file of the change: they are the change's regression
  tests. Leftover `node` acceptance scripts are a separate decision (kept out of the commit and archived in
  `.pi/pb/changes/<name>/`), not part of this plan.

## The planner

The lock rules say: *write the acceptance tests in the project's own test framework, where the tests of the code
you are changing live (JUnit next to `BotReplyMoverTest`, a `*.test.ts` beside the module), driving the real entry
point as those tests do; use a standalone `acceptance/<behaviour>.mjs` only where pb says the repository's tests
can't be proven.* The planner section gets one sentence per runner, not a framework tutorial.

## Order of work

1. `TestReport` with per-case attribution; parsers for JUnit XML (classname, file), vitest (file), pytest (file);
   unit tests from real Surefire, Gradle, pytest and vitest report samples.
2. The lock: `runner`/`cases` in `Lock` and `decodeLock` (absent = `node`), path classification, the rendered red-check
   commands with their validation, refusal messages. Tests: a Maven fixture project (a tiny `pom.xml`, one class) runs
   for real only where `mvn` is on PATH, skipped otherwise, like the sandbox tests; vitest runs for real (it is
   installable as a devDependency of the fixture); the classification and rendering are unit-tested everywhere.
3. The gate check, with abuse tests from the builder's side: the locked class excluded in `pom.xml`, a case
   deselected by tag, a case skipped, a report planted in the real tree, a renamed class with the same method names —
   each red.
4. Prompts (lock rules, builder's test list), AGENTS.md (the invariant and the known gap rewritten), README,
   CHANGELOG.

Each step lands with its tests; step 3 is the one that decides whether this is sound, so it gets the review.

## What it costs and saves

- **Saves:** the probe machinery in every non-JS project's tests; tests the planner writes in the language and style
  it just read; a contract that keeps running in CI after the change; no dead files in `git status`.
- **Costs:** a red check is a real Maven/Gradle run (tens of seconds) instead of `node`; the gate costs nothing
  extra. Four runner families to keep working, each behind a report parser pb already has.
- **Risk:** report attribution is the whole proof. A runner whose report pb misreads would let a missing case pass,
  so each parser is tested on real reports, and an unreadable or absent report is red, never green.
