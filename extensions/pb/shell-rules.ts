/**
 * The rules pb applies to shell commands, in one place. Pure: no Pi, no I/O.
 *
 * - A model-written test command that chains shells or reaches the network is never run without the human.
 * - While planning, a command that writes to a system outside this machine is refused (a heuristic: a script
 *   can still do anything, so this is a guard against the obvious, not a sandbox).
 * - How long a build session's shell command may run.
 */

/** Every built-in tool that executes a command; guards must cover all of them, not bash alone. */
export const EXECUTION_TOOLS = new Set(["bash", "powershell"]);

/** A command that chains shells, substitutes, redirects or reaches the network: it needs the human's eyes. */
export function suspiciousCommand(command: string): boolean {
  const c = command.trim();
  if (/[;`$<>|\n]/.test(c)) return true;
  if (/&/.test(c)) return true;
  return /\b(curl|wget)\b/.test(c);
}

/**
 * A shell line as words, with quotes and escapes removed. Operators and redirections stay as their own
 * tokens, and a substitution is flagged: a strict check must fail closed on text it cannot read plainly.
 */
interface ShellCommand {
  words: string[];
  substitution: boolean;
}

function shellCommands(command: string): ShellCommand[] {
  const out: ShellCommand[] = [];
  let current: string[] = [];
  let word = "";
  let hasWord = false;
  let quote: string | undefined;
  let substitution = false;
  const endWord = () => {
    if (hasWord) {
      current.push(word);
      word = "";
      hasWord = false;
    }
  };
  const endCommand = () => {
    endWord();
    if (current.length) {
      out.push({ words: current, substitution });
      current = [];
      substitution = false;
    }
  };
  for (let i = 0; i < command.length; i++) {
    const c = command[i];
    if (quote) {
      if (c === "\\" && quote === '"' && i + 1 < command.length) {
        word += command[++i];
        continue;
      }
      if (c === quote) quote = undefined;
      else {
        word += c;
        hasWord = true;
      }
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      hasWord = true;
    } else if (c === "\\" && i + 1 < command.length) {
      word += command[++i];
      hasWord = true;
    } else if (c === "$" && (command[i + 1] === "(" || command[i + 1] === "{")) substitution = true;
    else if (c === "`") {
      substitution = true;
      endCommand();
    } else if (c === "(" || c === ")") endCommand();
    else if (c === "<" || c === ">") {
      endWord();
      current.push(c);
    } else if (";|&\n".includes(c)) endCommand();
    else if (/\s/.test(c)) endWord();
    else {
      word += c;
      hasWord = true;
    }
  }
  endCommand();
  return out;
}

/** Deliberately cautious raw patterns for the planning shell, where a script can still do anything. */
const HTTP_WRITE =
  /(?:^|[\s(`"'=])(?:[^\s(`"'=]*\/)?(?:curl|wget|xh|http|https)(?=\s|$)[\s\S]*?(?:\s-[A-Za-z]*X\s*(?:POST|PUT|PATCH|DELETE)\b|\s--request[=\s]+(?:POST|PUT|PATCH|DELETE)\b|\s(?:-[A-Za-z]*[dFT]|--data\S*|--json|--form\S*|--upload-file|--post-data|--post-file)(?=[\s=,'"@]|$)|\s--method[=\s]+(?:POST|PUT|PATCH|DELETE)\b|\s(?:POST|PUT|PATCH|DELETE)(?=\s|$))/i;
const LOOSE_PATTERNS: { name: string; test: RegExp | ((command: string) => boolean) }[] = [
  { name: "a write through a database client", test: /\b(psql|mysql|mariadb|mongo|mongosh|redis-cli|cqlsh|clickhouse-client|sqlcmd)\b[\s\S]*\b(insert|update|delete|drop|truncate|alter|grant|revoke|create|merge|upsert|replace|copy|flushall|flushdb|del|set)\b/i },
  { name: "a script fed to a database client", test: /\b(psql|mysql|mariadb|mongosh|sqlcmd)\b[\s\S]*(\s-f\s|\s--file[=\s]|<)/i },
  { name: "a change to a Kubernetes cluster", test: /\bkubectl\s+(?:\S+\s+)*?(delete|apply|create|replace|patch|edit|scale|rollout|exec|cp|drain|cordon|uncordon|taint|label|annotate|set|run|expose|autoscale)\b/ },
  { name: "a Helm release change", test: /\bhelm\s+(install|upgrade|uninstall|delete|rollback)\b/ },
  { name: "an infrastructure change", test: /\b(terraform|tofu|pulumi)\s+(apply|destroy|import|taint|up|state\s+(rm|mv|push))\b/ },
  { name: "a cloud write", test: /\b(aws|gcloud|az)\b[\s\S]*\b(delete|remove|rm|put|create|update|modify|terminate|deploy|invoke|run-instances|cp|mv|sync|set)\b/i },
  { name: "an HTTP request that changes something", test: (command) => command.split(/[;|&\n`]/).some((c) => HTTP_WRITE.test(c)) },
  { name: "a remote shell or copy", test: /(^|[\s;&|(])(ssh|scp|sftp|rsync)\s/ },
  { name: "a push", test: /\bgit\s+push\b|\bdocker\s+push\b|\bnpm\s+publish\b|\bgh\s+(pr\s+merge|release\s+create|repo\s+delete)\b/ },
  { name: "a write hidden in git configuration", test: /GIT_CONFIG_(?:COUNT|KEY|VALUE)_\d*\s*=|\bgit\s+config\b[\s\S]*\balias\.|\bgit\b[\s\S]*\balias\./i },
];

/* One set of rules for both guards. A leaf is a plain command after wrappers and shells are peeled away. */
const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ash", "ksh"]);
const WRAPPERS = new Set(["sudo", "env", "timeout", "nice", "nohup", "command", "xargs", "busybox"]);
const INTERPRETERS = new Set(["node", "python", "python3", "perl", "ruby", "php"]);
/** Any of these can run hidden code from a flag; the list is a floor, not a boundary — see the known gap. */
const CODE_RUNNERS = new Set([...INTERPRETERS, "tsx", "ts-node", "deno", "bun", "esbuild", "pwsh", "powershell", "qjs", "awk", "gawk"]);
/** Wrapper options that take a value, so it isn't mistaken for the command being wrapped. */
const VALUE_OPTIONS = new Set(["-u", "-g", "-C", "-D", "-R", "-S", "-k", "-s", "-I", "-n", "-d", "-E", "-e", "-L", "-P", "-a", "--kill-after", "--signal", "--split-string", "--chdir", "--arg-file", "--replace", "--max-args", "--max-lines", "--delimiter", "--eof", "--max-procs", "--git-dir", "--work-tree"]);

const DB_CLIENTS = new Set(["psql", "mysql", "mariadb", "mongo", "mongosh", "redis-cli", "cqlsh", "clickhouse-client", "sqlcmd"]);
const SCRIPT_DB = new Set(["psql", "mysql", "mariadb", "mongosh", "sqlcmd"]);
const SQL_WRITES = new Set(["insert", "update", "delete", "drop", "truncate", "alter", "grant", "revoke", "create", "merge", "upsert", "replace", "copy", "flushall", "flushdb", "del", "set"]);
const KUBECTL_VERBS = new Set(["delete", "apply", "create", "replace", "patch", "edit", "scale", "rollout", "exec", "cp", "drain", "cordon", "uncordon", "taint", "label", "annotate", "set", "run", "expose", "autoscale"]);
const HELM_VERBS = new Set(["install", "upgrade", "uninstall", "delete", "rollback"]);
const INFRA_VERBS = new Set(["apply", "destroy", "import", "taint", "up", "rm", "mv", "push", "state"]);
const CLOUD = new Set(["aws", "gcloud", "az"]);
const CLOUD_WRITES = new Set(["delete", "remove", "rm", "put", "create", "update", "modify", "terminate", "deploy", "invoke", "run-instances", "cp", "mv", "sync", "set"]);
const HTTP_CLIENTS = new Set(["curl", "wget", "xh", "http", "https"]);
const HTTP_METHODS = new Set(["post", "put", "patch", "delete"]);
const REMOTE_SHELL = new Set(["ssh", "scp", "sftp", "rsync"]);

const exeOf = (words: string[]) => (words[0] ?? "").split("/").pop() ?? "";

interface Leaf {
  exe: string;
  /** the first word as written: a path to a file named `node` is not the `node` runner. */
  rawExe: string;
  args: string[];
  tokens: string[];
  significant: string[];
  redirect: boolean;
  unknown: boolean;
  /** a dash-prefixed argument to an interpreter can load or run code, however it is spelled */
  codeBearing: boolean;
}

/** Strip a wrapper's own flags so the command it runs becomes the command word. */
function stripWrapper(exe: string, args: string[]): { args: string[]; assignment: boolean } {
  const out: string[] = [];
  let started = false;
  let assignment = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (!started && /^[A-Za-z_][\w-]*=/.test(a)) {
      assignment = true;
      continue;
    }
    if (!started && (exe === "timeout" || exe === "nice") && /^\d+[smhd]?$/.test(a)) continue;
    if (!started && a.startsWith("-")) {
      if (VALUE_OPTIONS.has(a)) i++;
      continue;
    }
    started = true;
    out.push(a);
  }
  return { args: out, assignment };
}

/** Peel wrappers, shells and `eval` down to plain commands; unreadable lines are unknown, interpreter flags code-bearing. */
function unwrap(words: string[], depth: number): { leaves: string[][]; unknown: boolean; assignment: boolean; codeBearing: boolean } {
  if (depth > 8) return { leaves: [words], unknown: true, assignment: false, codeBearing: false };
  if (!words.length) return { leaves: [], unknown: false, assignment: false, codeBearing: false };
  const exe = exeOf(words);
  if (SHELLS.has(exe) || exe === "eval") {
    const at = exe === "eval" ? 0 : words.indexOf("-c");
    if (at >= 0 && at + 1 < words.length) {
      const leaves: string[][] = [];
      let unknown = false;
      let assignment = false;
      let codeBearing = false;
      for (const part of shellCommands(words.slice(at + 1).join(" "))) {
        const inner = unwrap(part.words, depth + 1);
        leaves.push(...inner.leaves);
        unknown ||= inner.unknown || part.substitution;
        assignment ||= inner.assignment;
        codeBearing ||= inner.codeBearing;
      }
      return { leaves, unknown, assignment, codeBearing };
    }
  }
  if (WRAPPERS.has(exe)) {
    const stripped = stripWrapper(exe, words.slice(1));
    if (stripped.args.length) {
      const inner = unwrap(stripped.args, depth + 1);
      return { ...inner, assignment: inner.assignment || stripped.assignment };
    }
  }
  // Shells are included: `bash -lc '…'` is not a plain `-c` word to peel, but its flag cluster still runs code.
  if ((CODE_RUNNERS.has(exe) || SHELLS.has(exe)) && words.slice(1).some((a) => a.startsWith("-"))) return { leaves: [words], unknown: false, assignment: false, codeBearing: true };
  return { leaves: [words], unknown: false, assignment: false, codeBearing: false };
}

/** Split `-da=1` into `-d a=1` and `-XPOST` into `-X POST`, so flags match with their attached values. */
/** Long single-dash option names must stay whole so a rule can recognise them. */
const KEEP_SHORT = new Set(["-exec", "-execdir", "-ok", "-okdir", "-upload-pack", "-to-command"]);
const expandShort = (word: string): string[] => {
  const m = word.startsWith("--") || KEEP_SHORT.has(word) ? null : /^-([A-Za-z])(.+)$/.exec(word);
  return m ? [`-${m[1]}`, m[2]] : [word];
};

function leafOf(words: string[], unknown: boolean, codeBearing: boolean): Leaf {
  const exe = exeOf(words);
  const args = words.slice(1).flatMap(expandShort);
  const tokens = args.flatMap((a) => a.toLowerCase().match(/[a-z0-9]+/g) ?? []);
  const significant: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith("-")) {
      if (VALUE_OPTIONS.has(a)) i++;
      continue;
    }
    significant.push(a.toLowerCase());
  }
  return { exe, rawExe: words[0] ?? "", args, tokens, significant, redirect: words.some((w) => w === "<" || w === ">"), unknown, codeBearing };
}

function analyze(command: string): { leaves: Leaf[]; unknown: boolean; assignment: boolean } {
  const leaves: Leaf[] = [];
  let unknown = false;
  let assignment = false;
  for (const part of shellCommands(command)) {
    const peeled = unwrap(part.words, 0);
    for (const words of peeled.leaves) leaves.push(leafOf(words, peeled.unknown || part.substitution, peeled.codeBearing));
    unknown ||= peeled.unknown || part.substitution;
    assignment ||= peeled.assignment;
  }
  return { leaves, unknown, assignment };
}

/** Only flags that carry a write method or a body mean an HTTP write; a URL, header or output name never does. */
const HTTP_DATA_FLAGS = new Set(["-d", "--data", "--data-ascii", "--data-binary", "--data-raw", "--data-urlencode", "--json", "-f", "--form", "--form-string", "-t", "--upload-file", "--post-data", "--post-file"]);

const httpWrite = (l: Leaf): boolean => {
  const args = l.args.map((a) => a.toLowerCase());
  const valueOf = (flag: string): string | undefined => {
    const at = args.indexOf(flag);
    if (at >= 0) return args[at + 1];
    return args.find((a) => a.startsWith(`${flag}=`))?.slice(flag.length + 1);
  };
  const method = valueOf("-x") ?? valueOf("--request") ?? valueOf("--method");
  if (method && HTTP_METHODS.has(method)) return true;
  if (args.some((a) => HTTP_DATA_FLAGS.has(a) || (a.startsWith("--") && HTTP_DATA_FLAGS.has(a.split("=")[0])))) return true;
  if (l.exe === "http" || l.exe === "https") {
    const first = args.find((a) => !a.startsWith("-"));
    if (first && HTTP_METHODS.has(first)) return true;
  }
  return false;
};

/** The one rule set, applied to a plain leaf: why it writes to a system outside this machine, or undefined. */
function matchLeaf(l: Leaf): string | undefined {
  // A client whose operation is renamed or supplied through its own config can hide the very write we refuse.
  if (l.exe === "git" && l.args.some((a) => /^--config-env/.test(a) || /^-c$/i.test(a)) && l.args.some((a) => /alias\./i.test(a)))
    return "a write hidden in git configuration";
  if ((l.exe === "curl" || l.exe === "wget") && l.args.some((a) => /^(-K|--config\b|--config=)/i.test(a)))
    return "a write hidden in a client config file";
  if (DB_CLIENTS.has(l.exe) && l.tokens.some((t) => SQL_WRITES.has(t))) return "a write through a database client";
  if (SCRIPT_DB.has(l.exe) && (l.tokens.includes("f") || l.tokens.includes("file") || l.redirect)) return "a script fed to a database client";
  if (l.exe === "kubectl" && l.significant.some((t) => KUBECTL_VERBS.has(t))) return "a change to a Kubernetes cluster";
  if (l.exe === "helm" && l.significant.some((t) => HELM_VERBS.has(t))) return "a Helm release change";
  if (["terraform", "tofu", "pulumi"].includes(l.exe) && l.significant.some((t) => INFRA_VERBS.has(t))) return "an infrastructure change";
  if (CLOUD.has(l.exe) && l.tokens.some((t) => CLOUD_WRITES.has(t))) return "a cloud write";
  if (HTTP_CLIENTS.has(l.exe) && httpWrite(l)) return "an HTTP request that changes something";
  if (REMOTE_SHELL.has(l.exe)) return "a remote shell or copy";
  if (["git", "docker"].includes(l.exe) && l.significant.includes("push")) return "a push";
  if (l.exe === "npm" && l.significant.includes("publish")) return "a push";
  if (l.exe === "gh" && l.significant.some((t) => ["merge", "create", "delete"].includes(t))) return "a push";
  // Commands that hand a string to a shell: no flag, substitution or redirect is needed for arbitrary code.
  if (l.exe === "git" && (l.args.some((a) => /^--(?:upload-pack|exec|receive-pack)=/i.test(a)) || l.args.some((a) => /^ext::/i.test(a)) || l.args.some((a) => /core\.sshCommand|protocol\.ext\./i.test(a))))
    return "a shell hidden in a git argument";
  if (l.exe === "find" && l.args.some((a) => /^-?(?:exec|execdir|ok|okdir)$/.test(a))) return "a shell hidden in a find argument";
  if (l.exe === "tar" && l.args.some((a) => /^--to-command(?:=|$)/.test(a))) return "a shell hidden in a tar argument";
  return undefined;
}

const firstMatch = (leaves: Leaf[]) => {
  for (const leaf of leaves) {
    const reason = matchLeaf(leaf);
    if (reason) return reason;
  }
  return undefined;
};

/** Why planning may not run this command (it would write outside this machine), or undefined; cautious by design. */
export function remoteWriteRefusal(command: string): string | undefined {
  const found = firstMatch(analyze(command).leaves);
  if (found) return found;
  return LOOSE_PATTERNS.find((r) => (typeof r.test === "function" ? r.test(command) : r.test.test(command)))?.name;
}

/**
 * The only commands pb runs unattended are local test invocations. An allowlist of their shapes is the safety
 * boundary: shell has unbounded ways to invoke a client, so a denylist can only ever lag behind the next
 * prefix, wrapper or flag. Anything not plainly one of these needs the human's eyes.
 */
/** Flags that only steer a test runner's output or selection, never load code or change the shell it uses. */
const SAFE_FLAGS: Record<string, Set<string>> = {
  node: new Set(["--test", "--test-only", "--test-name-pattern", "--test-skip-pattern", "--test-reporter", "--test-reporter-destination", "--test-timeout", "--test-concurrency"]),
  npm: new Set(["--silent", "-s", "--no-audit", "--no-fund"]),
  // A reporter value can name a module to load, and an output path can name any file: neither is safe as data.
  npx: new Set(["--run", "--silent"]),
};
const safeArgs = (args: string[], flags: Set<string>): boolean => args.every((a) => !a.startsWith("-") || flags.has(a.split("=")[0]));

/** The fixed local test forms a package script may stand for; any other script can be a remote write. */
const npmTestForm = (args: string[]): boolean =>
  (args[0] === "test" || args[0] === "ci" || (args[0] === "run" && /^(?:test|check|verify|lint)(?::[\w.-]+)?$/.test(args[1] ?? ""))) && safeArgs(args.slice(1), SAFE_FLAGS.npm);

const RUNNERS: Record<string, (args: string[]) => boolean> = {
  // Fail closed on flags: a loader or a config/shell flag is arbitrary code, however the command is spelled.
  node: (a) => {
    if (!a.length) return false;
    const first = a[0];
    if (first.startsWith("-") && first !== "--test" && first !== "--test-only") return false;
    return safeArgs(first === "--test" || first === "--test-only" ? a.slice(1) : a, SAFE_FLAGS.node);
  },
  npm: npmTestForm,
  npx: (a) => ["vitest", "jest", "tsc", "playwright", "cypress"].includes(a[0] ?? "") && safeArgs(a.slice(1), SAFE_FLAGS.npx),
  yarn: npmTestForm,
  pnpm: npmTestForm,
  bun: npmTestForm,
  deno: (a) => a[0] === "test" && safeArgs(a.slice(1), SAFE_FLAGS.node),
  vitest: (a) => safeArgs(a, SAFE_FLAGS.npx),
  jest: (a) => safeArgs(a, SAFE_FLAGS.npx),
  tsc: (a) => safeArgs(a, SAFE_FLAGS.node),
  pytest: (a) => safeArgs(a, new Set(["-q"])),
  python: (a) => (a[0] === "-m" ? a[1] === "pytest" : !!a[0] && !a[0].startsWith("-")) && safeArgs(a.slice(1), new Set(["-m"])),
  python3: (a) => (a[0] === "-m" ? a[1] === "pytest" : !!a[0] && !a[0].startsWith("-")) && safeArgs(a.slice(1), new Set(["-m"])),
  go: (a) => a[0] === "test" && safeArgs(a.slice(1), new Set()),
  cargo: (a) => a[0] === "test" && safeArgs(a.slice(1), new Set()),
  mvn: (a) => a.includes("test") && safeArgs(a, new Set(["-B", "-q"])),
  mvnw: (a) => a.includes("test") && safeArgs(a, new Set(["-B", "-q"])),
  gradle: (a) => a.includes("test") && safeArgs(a, new Set(["-q"])),
  gradlew: (a) => a.includes("test") && safeArgs(a, new Set(["-q"])),
};

/** The project's own build-tool wrapper, at the repository root: the same tool, run from the project. */
const RUNNER_PATHS = new Set(["./mvnw", "./gradlew"]);

const plainRunner = (leaf: Leaf): boolean =>
  (leaf.rawExe === leaf.exe || RUNNER_PATHS.has(leaf.rawExe)) && !leaf.redirect && (RUNNERS[leaf.exe]?.(leaf.args) ?? false);

/**
 * The strict form for a command pb is about to run: a known remote write is named, and anything that is not
 * plainly one local test invocation is refused rather than allowed. `exec git push`, `bash -lc`, a leading
 * `FOO=bar`, an unknown wrapper and an interpreter eval are all refused without having to be enumerated.
 */
export function remoteWriteAtCommand(command: string): string | undefined {
  const { leaves, unknown, assignment } = analyze(command);
  const known = firstMatch(leaves);
  if (known) return known;
  // A stripped NAME=value can make an interpreter load arbitrary code (NODE_OPTIONS, PYTHONPATH, …):
  // the resulting leaf is not a command pb can verify, whatever its name.
  return leaves.length === 1 && !unknown && !assignment && plainRunner(leaves[0]) ? undefined : "a command pb cannot verify as a plain local test";
}

/** A project-defined task or a downloaded file can run code the parser never sees; fail closed on both. */
const PACKAGE_MANAGERS = new Set(["npm", "yarn", "pnpm", "bun"]);
const PACKAGE_EXECUTORS = new Set(["npx", "bunx"]);
const NPX_RUNNERS = new Set(["vitest", "jest", "tsc", "playwright", "cypress"]);
const npxTestForm = (args: string[]): boolean => NPX_RUNNERS.has(args[0] ?? "") && args.every((a) => !a.startsWith("-") || SAFE_FLAGS.npx.has((a.split("=")[0] ?? "")));
const DOWNLOAD_CLIENTS = new Set(["curl", "wget"]);
const DOWNLOAD_OUTPUT_FLAGS = new Set(["-o", "--output", "-O", "--remote-name", "-J", "--remote-header-name", "--output-dir", "--output-document", "--output-file", "--content-disposition"]);

/**
 * pb_try may run any local command, so an allowlist of runners would defeat its purpose. What can still be
 * bounded is whether the line is plain enough to judge at all: a substitution, variable, assignment, second
 * command, redirect or wrapped executable can hide a remote write from the parser, so it is refused before
 * the pattern check. A plain `node script.mjs`, `python3 script.py`, `make`, `go test ./...` or allowlisted
 * local test command is left alone; an interpreter flag, a project-defined task and a download to a file
 * are refused, since each can run code the command itself never shows.
 */
export function remoteWriteAtExperiment(command: string): string | undefined {
  const { leaves, unknown, assignment } = analyze(command);
  const known = firstMatch(leaves);
  if (known) return known;
  const plain = leaves.length === 1 && leaves[0];
  if (
    !plain ||
    unknown ||
    assignment ||
    plain.redirect ||
    plain.rawExe !== plain.exe ||
    /^[A-Za-z_][\w-]*=/.test(plain.rawExe) ||
    /[$`]/.test(plain.rawExe) ||
    plain.args.some((a) => /[$`]/.test(a))
  )
    return "a command pb cannot verify as a plain local command";
  if (plain.codeBearing) return "an interpreter flag that can load or run code";
  if (CODE_RUNNERS.has(plain.exe) && plain.args.some((a) => ["eval", "exec"].includes(a.toLowerCase()))) return "code written as an argument";
  // awk's program is a positional argument, not a flag; PB never needs it, so fail closed on any program.
  if (["awk", "gawk"].includes(plain.exe) && plain.args.length) return "a program written as an argument";
  // Even a fixed `npm test` or bare `make` is a project-defined task: the scratch copy can rewrite the
  // package script or Makefile before the command runs, so no spelling of them is verifiable from the line.
  if (PACKAGE_MANAGERS.has(plain.exe)) return "a project-defined task";
  if (PACKAGE_EXECUTORS.has(plain.exe) && !npxTestForm(plain.args)) return "a downloaded or project-defined task";
  if (plain.exe === "make") return "a project-defined task";
  if (DOWNLOAD_CLIENTS.has(plain.exe) && plain.args.some((a) => DOWNLOAD_OUTPUT_FLAGS.has(a.split("=")[0] ?? ""))) return "a download written to a file";
  return undefined;
}

/** A value as one POSIX shell word. */
export const shellQuote = (value: string): string => `'${value.replace(/'/g, `'\\''`)}'`;

const squash = (s: string) => s.trim().replace(/\s+/g, " ");

/** One of the project's own gate commands, alone or behind a `cd <dir> &&` or `timeout <n>` prefix. */
export function isGateCommand(command: string, gateCommands: string[]): boolean {
  let c = squash(command);
  for (;;) {
    const stripped = c.replace(/^cd\s+\S+\s*&&\s*/, "").replace(/^timeout\s+(?:-\S+\s+)*\d+[smhd]?\s+/, "");
    if (stripped === c) break;
    c = stripped;
  }
  const parts = shellCommands(c);
  if (parts.length !== 1 || parts[0].substitution || parts[0].words.some((w) => w === "<" || w === ">")) return false;
  const words = parts[0].words.join(" ");
  return gateCommands.map(squash).filter(Boolean).some((g) => words === g || words.startsWith(`${g} `));
}

/**
 * The longest a build session's shell command may run, in seconds, or undefined for no limit: the project's
 * own gate commands get the gate's limit, everything else the shell limit, and a shorter limit the model
 * asked for is kept.
 */
export function commandCap(o: { command: string; asked?: number; shellSec: number; gateSec: number; gateCommands: string[] }): number | undefined {
  const limit = isGateCommand(o.command, o.gateCommands) ? o.gateSec : o.shellSec;
  const cap = limit > 0 ? limit : undefined;
  const asked = typeof o.asked === "number" && Number.isFinite(o.asked) && o.asked > 0 ? o.asked : undefined;
  if (cap === undefined) return asked;
  return asked !== undefined && asked < cap ? asked : cap;
}

/* ------------------------------------------ pb_try's shell ------------------------------------------ */

/** Credentials pb_try's shell never sees: databases, clouds, clusters, registries, agents. Not configurable, on purpose. */
const DROPPED_ENV = [
  "DATABASE_URL", "*_DATABASE_URL", "DB_URL", "PGHOST", "PGHOSTADDR", "PGUSER", "PGPASSWORD", "PGDATABASE", "PGSERVICE", "PGSSLKEY",
  "MYSQL_HOST", "MYSQL_PWD", "MYSQL_ROOT_PASSWORD", "MONGO_URL", "MONGODB_URI", "MONGODB_PASSWORD", "REDIS_URL", "REDIS_PASSWORD",
  "DATABASE_PASSWORD", "DB_PASSWORD", "GH_ENTERPRISE_TOKEN", "NPM_CONFIG_TOKEN", "SLACK_SIGNING_SECRET",
  "AWS_*", "AZURE_*", "GOOGLE_APPLICATION_CREDENTIALS", "CLOUDSDK_*", "KUBECONFIG", "SSH_AUTH_SOCK", "VAULT_TOKEN", "GH_TOKEN", "GITHUB_TOKEN", "NPM_TOKEN",
  // git: config injection, ssh/credential helpers, worktree/gitdir overrides, safe.directory, namespace.
  "GIT_*", "SSH_*", "GIT_DIR", "GIT_WORK_TREE", "GIT_NAMESPACE", "GIT_CONFIG_*", "GIT_SSH*", "GIT_ASKPASS", "SSH_ASKPASS", "GIT_PROXY_COMMAND", "GIT_CREDENTIAL_HELPER", "GIT_TERMINAL_PROMPT",
  // registries / package managers / CI: alternate index, auth, userconfig.
  "NPM_CONFIG_*", "NPM_*", "PIP_*", "PIPX_*", "UV_*", "POETRY_*", "CAAS_*", "CARGO_*", "GOPROXY", "GONOPROXY", "GONOSUMDB", "GONOSUMCHECK", "GOPRIVATE", "GOFLAGS", "GO111MODULE",
  // session / harness: the trier must not re-enter pb or re-target the model.
  "PI_PB_*",
  // Model-provider keys: a trier could print its own environment into the answer and the saved transcript.
  "*_API_KEY", "*_AUTH_TOKEN", "*_OAUTH_TOKEN", "*_ACCESS_KEY", "API_KEY", "AUTH_TOKEN", "HF_TOKEN", "HUGGING_FACE_HUB_TOKEN", "ANTHROPIC_*", "CLAUDE_*", "OPENAI_*", "OPENROUTER_*", "GEMINI_*", "GROQ_*",
];

/** Credential files the common tools fall back to, pointed at nothing so an unset variable doesn't lead to them. */
const NEUTRALIZED_FILES = ["KUBECONFIG", "AWS_CONFIG_FILE", "AWS_SHARED_CREDENTIALS_FILE", "PGPASSFILE", "PGSERVICEFILE", "CLOUDSDK_CONFIG"];

/** Where those tools look inside a fresh, empty private home, so a file-backed login cannot reach the real one. */
const PRIVATE_CONFIG_FILES: Record<string, string> = {
  KUBECONFIG: ".kube/config",
  AWS_CONFIG_FILE: ".aws/config",
  AWS_SHARED_CREDENTIALS_FILE: ".aws/credentials",
  PGPASSFILE: ".pgpass",
  PGSERVICEFILE: ".pg_service.conf",
  CLOUDSDK_CONFIG: ".config/gcloud",
};

const envMatches = (name: string, pattern: string) =>
  pattern.endsWith("*") ? name.startsWith(pattern.slice(0, -1)) : pattern.startsWith("*") ? name.endsWith(pattern.slice(1)) : name === pattern;

/**
 * The shell prefix that runs a command without the credentials above (`also` adds names). With `privateHome`,
 * tools that read config files instead of tokens are redirected into that empty directory as well: unsetting
 * a variable is no use when `gh auth token` or `git` can find the real login on disk. Pi's own process keeps
 * its model keys: only the model's shell loses them. POSIX syntax: Pi's bash tool spawns sh everywhere.
 */
export function scrubPrefix(env: Record<string, string | undefined>, also: string[] = [], privateHome?: string): string {
  const patterns = [...DROPPED_ENV, ...also];
  // A fixed list always lags real environments; any name that says it holds a secret goes too.
  const secretName = /(?:PASS|PWD|SECRET|TOKEN|KEY|CREDENTIAL|PRIVATE|AUTH|GIT_SSH|GIT_ASKPASS|GIT_CONFIG|SSH_ASKPASS)/i;
  const unset = Object.keys(env).filter((n) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(n) && (secretName.test(n) || patterns.some((p) => envMatches(n, p))));
  const config = privateHome
    ? [
        `HOME=${shellQuote(privateHome)}`,
        `XDG_CONFIG_HOME=${shellQuote(`${privateHome}/.config`)}`,
        `GH_CONFIG_DIR=${shellQuote(`${privateHome}/.config/gh`)}`,
        `NPM_CONFIG_USERCONFIG=${shellQuote(`${privateHome}/.npmrc`)}`,
        ...NEUTRALIZED_FILES.map((n) => `${n}=${shellQuote(`${privateHome}/${PRIVATE_CONFIG_FILES[n]}`)}`),
      ]
    : NEUTRALIZED_FILES.map((n) => `${n}=/dev/null`);
  return `${unset.length ? `unset ${unset.sort().join(" ")}; ` : ""}export ${config.join(" ")}; `;
}

/** What Pi's bash says when its timeout fires. */
export const TIMED_OUT = /Command timed out after (\d+) seconds/;
