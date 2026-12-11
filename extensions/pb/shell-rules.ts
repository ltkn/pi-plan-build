/**
 * The rules pb applies to shell commands, in one place. Pure: no Pi, no I/O.
 *
 * - Which shell commands the human is asked about before they run (`commandRisk`): a heuristic that names the
 *   obvious risks (remote writes, logins, changes outside what the session may change), never a sandbox.
 * - How long a build session's shell command may run, and the credential scrub for pb_try's shell.
 */

import { safeLine } from "./markdown.ts";

/** Every built-in tool that executes a command; guards must cover all of them, not bash alone. */
export const EXECUTION_TOOLS = new Set(["bash", "powershell"]);

/** Characters that reorder or repaint text: a dialog that shows them raw is not one a human can approve. */
const HIDDEN_CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u00AD\u061C\u180E\u200B-\u200F\u2028\u2029\u202A-\u202E\u2060\u2066-\u2069\uFEFF]/;

export const hasHiddenControl = (text: string): boolean => HIDDEN_CONTROL.test(text);

/**
 * A shell line as words, with quotes and escapes removed. Operators and redirections stay as their own
 * tokens, and a substitution is flagged: a strict check must fail closed on text it cannot read plainly.
 */
interface ShellCommand {
  words: string[];
  substitution: boolean;
}

/** A redirection operator that continues with `&` or `|` (`2>&1`, `>&-`, `>|file`) rather than ending the command there. */
const continuesRedirect = (command: string, at: number, afterRedirect: boolean): boolean =>
  (command[at] === "&" && (afterRedirect || command[at + 1] === ">")) || (command[at] === "|" && afterRedirect && command[at - 1] === ">");

function shellCommands(command: string): ShellCommand[] {
  const out: ShellCommand[] = [];
  let current: string[] = [];
  let word = "";
  let hasWord = false;
  let quote: string | undefined;
  let substitution = false;
  let afterRedirect = false;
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
    const redirectBefore = afterRedirect;
    afterRedirect = false;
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
    } else if (c === "$" && command[i + 1] === "(") substitution = true;
    else if (c === "`") {
      substitution = true;
      endCommand();
    } else if (c === "(" || c === ")") endCommand();
    else if (c === "<" || c === ">") {
      endWord();
      current.push(c);
      afterRedirect = true;
    } else if (continuesRedirect(command, i, redirectBefore)) continue;
    else if (";|&\n".includes(c)) endCommand();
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
const WRAPPERS = new Set(["sudo", "env", "timeout", "gtimeout", "nice", "nohup", "command", "builtin", "xargs", "busybox", "exec", "coproc", "setsid", "flock", "stdbuf", "ionice", "taskset", "parallel"]);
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
  /** the peel passed through `xargs`: this command's path operands come from its input, not its text */
  viaXargs: boolean;
}

/** Options that take a value for one wrapper only: the same spelling is a boolean flag elsewhere (`env -i` clears the environment; `stdbuf -i` sizes a buffer). */
const WRAPPER_VALUES: Record<string, readonly string[]> = {
  stdbuf: ["-i", "-o", "-e"],
  ionice: ["-c", "-n", "-u", "-p"],
  taskset: ["-c"],
  flock: ["-w", "-E", "--timeout", "--conflict-exit-code"],
};

/** Strip a wrapper's own flags so the command it runs becomes the command word, by each wrapper's grammar: `timeout`'s duration, `flock`'s lockfile operand, `command -v` (which executes nothing) peeling to nothing. Also returns the names `env` assigns and the directory it changes into, which the loop tracks like its own. */
function stripWrapper(exe: string, args: string[]): { args: string[]; assignment: boolean; names: string[]; chdir?: string } {
  if (exe === "command" && args.some((a, i) => i === 0 && /^-[A-Za-z]*[vV]/.test(a))) return { args: [], assignment: false, names: [] };
  const out: string[] = [];
  const names: string[] = [];
  let chdir: string | undefined;
  let started = false;
  let assignment = false;
  let lockfileSkipped = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (!started && /^[A-Za-z_][\w-]*=/.test(a)) {
      assignment = true;
      names.push(a.slice(0, a.indexOf("=")));
      continue;
    }
    if (!started && exe === "env") {
      if (a === "--chdir" || a === "-C") chdir = args[i + 1];
      else if (a.startsWith("--chdir=")) chdir = a.slice("--chdir=".length);
      else if (/^-C./.test(a)) chdir = a.slice(2);
    }
    if (!started && exe === "flock" && !lockfileSkipped && !a.startsWith("-")) {
      lockfileSkipped = true;
      continue;
    }
    if (!started && (exe === "timeout" || exe === "gtimeout") && /^\d+(\.\d+)?[smhd]?$/.test(a)) continue;
    if (!started && exe === "nice" && /^\d+[smhd]?$/.test(a)) continue;
    if (!started && a.startsWith("-")) {
      if (VALUE_OPTIONS.has(a) || WRAPPER_VALUES[exe]?.includes(a)) i++;
      continue;
    }
    started = true;
    out.push(a);
  }
  return { args: out, assignment, names, ...(chdir !== undefined ? { chdir } : {}) };
}

/** What peeling a command leaves the loop knowing about it, beyond the plain commands themselves. */
interface Peel {
  leaves: string[][];
  unknown: boolean;
  assignment: boolean;
  codeBearing: boolean;
  /** the chain passed through an elevating wrapper (`sudo` peels away like any wrapper; this is the trace) */
  elevated: boolean;
  /** variable names the chain assigns (`env NAME=value …`), for the rules that read assigned state in order */
  assignedNames: string[];
  /** the directory an `env --chdir` in the chain changes into before the command runs */
  chdir?: string;
  /** the chain passed through `xargs`, whose operands come from its input, not its text */
  viaXargs: boolean;
}

/** Peel a script string (a shell's `-c` argument, `flock -c`'s) into the commands it runs. */
function peelScript(script: string, depth: number): Peel {
  const leaves: string[][] = [];
  const assignedNames: string[] = [];
  let unknown = false;
  let assignment = false;
  let codeBearing = false;
  let elevated = false;
  let viaXargs = false;
  let chdir: string | undefined;
  for (const part of shellCommands(script)) {
    const inner = unwrap(part.words, depth + 1);
    leaves.push(...inner.leaves);
    unknown ||= inner.unknown || part.substitution;
    assignment ||= inner.assignment;
    codeBearing ||= inner.codeBearing;
    elevated ||= inner.elevated;
    viaXargs ||= inner.viaXargs;
    assignedNames.push(...inner.assignedNames);
    if (inner.chdir !== undefined) chdir = inner.chdir;
  }
  return { leaves, unknown, assignment, codeBearing, elevated, assignedNames, viaXargs, ...(chdir !== undefined ? { chdir } : {}) };
}

/** Peel wrappers, shells and `eval` down to plain commands; unreadable lines are unknown, interpreter flags code-bearing. */
function unwrap(words: string[], depth: number): Peel {
  if (depth > 8) return { leaves: [words], unknown: true, assignment: false, codeBearing: false, elevated: false, assignedNames: [], viaXargs: false };
  if (!words.length) return { leaves: [], unknown: false, assignment: false, codeBearing: false, elevated: false, assignedNames: [], viaXargs: false };
  const exe = exeOf(words);
  if (SHELLS.has(exe) || exe === "eval") {
    // `-c` may sit in a flag cluster (`bash -lc '…'`): the script is still the next word.
    const at = exe === "eval" ? 0 : words.findIndex((w, i) => i > 0 && /^-[A-Za-z]*c[A-Za-z]*$/.test(w));
    if (at >= 0 && at + 1 < words.length) return peelScript(words.slice(at + 1).join(" "), depth);
  }
  if (exe === "flock") {
    // `flock -c '…'` / `--command '…'` runs a shell string, like a shell's own `-c`.
    const attached = words.findIndex((w, i) => i > 0 && w.startsWith("--command="));
    const at = words.findIndex((w, i) => i > 0 && (w === "--command" || /^-[A-Za-z]*c[A-Za-z]*$/.test(w)));
    const script = attached >= 0 ? words[attached].slice("--command=".length) : at >= 0 && at + 1 < words.length ? words[at + 1] : undefined;
    if (script !== undefined) return peelScript(script, depth);
  }
  if (exe === "coproc") {
    // `coproc [NAME] { list; }`: the brace group's commands are the leaves (later `;` parts judge themselves).
    const at = words.indexOf("{");
    if (at >= 0) return unwrap(words.slice(at + 1).filter((w) => w !== "}"), depth + 1);
  }
  if (WRAPPERS.has(exe)) {
    const stripped = stripWrapper(exe, words.slice(1));
    if (stripped.args.length) {
      const inner = unwrap(stripped.args, depth + 1);
      // Elevation is recorded as wrappers peel: `sudo` is itself a wrapper, so by the leaf it is gone —
      // the fact that the chain passed through it is the only trace, and it must survive to the loop.
      return {
        ...inner,
        assignment: inner.assignment || stripped.assignment,
        elevated: inner.elevated || ELEVATE.has(exe),
        assignedNames: [...inner.assignedNames, ...stripped.names],
        chdir: inner.chdir ?? stripped.chdir,
        viaXargs: inner.viaXargs || exe === "xargs",
      };
    }
  }
  // Shells are included: `bash -lc '…'` is not a plain `-c` word to peel, but its flag cluster still runs code.
  if ((CODE_RUNNERS.has(exe) || SHELLS.has(exe)) && words.slice(1).some((a) => a.startsWith("-"))) return { leaves: [words], unknown: false, assignment: false, codeBearing: true, elevated: false, assignedNames: [], viaXargs: false };
  // An executor pb has no grammar for, wrapping a command pb does have rules for: fail closed. The peel is
  // speculative and used only to flag the leaf unknown (the main loop asks); write targets are never judged
  // through it, so a mis-peel cannot invent an outside path — at worst it asks about a benign oddity once.
  if (!KNOWN_HEADS.has(exe)) {
    const stripped = stripWrapper(exe, words.slice(1));
    const head = stripped.args[0] ? exeOf(stripped.args) : "";
    if (head && RISKY_HEADS.has(head)) return { leaves: [words], unknown: true, assignment: stripped.assignment, codeBearing: false, elevated: false, assignedNames: stripped.names, viaXargs: false };
  }
  return { leaves: [words], unknown: false, assignment: false, codeBearing: false, elevated: false, assignedNames: [], viaXargs: false };
}

/** Split `-da=1` into `-d a=1` and `-XPOST` into `-X POST`, so flags match with their attached values. */
/** Long single-dash option names must stay whole so a rule can recognise them. */
const KEEP_SHORT = new Set(["-exec", "-execdir", "-ok", "-okdir", "-upload-pack", "-to-command"]);
const expandShort = (word: string): string[] => {
  const m = word.startsWith("--") || KEEP_SHORT.has(word) ? null : /^-([A-Za-z])(.+)$/.exec(word);
  return m ? [`-${m[1]}`, m[2]] : [word];
};

function leafOf(words: string[], unknown: boolean, codeBearing: boolean, viaXargs = false): Leaf {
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
  return { exe, rawExe: words[0] ?? "", args, tokens, significant, redirect: words.some((w) => w === "<" || w === ">"), unknown, codeBearing, viaXargs };
}

/** Shell keywords that can stand before a command (`…; do rm -rf x; done`): the command is what follows them. */
const KEYWORDS = new Set(["do", "then", "else", "elif", "if", "while", "until", "!", "{", "time"]);

/** `A=1 B=2 cmd …` (or `then A=1 cmd …`): the variables set for the command, and the command itself. */
function withoutAssignments(words: string[]): { words: string[]; assigned: string[] } {
  let at = 0;
  const assigned: string[] = [];
  for (; at < words.length; at++) {
    if (KEYWORDS.has(words[at])) continue;
    if (!/^[A-Za-z_][A-Za-z0-9_]*=/.test(words[at])) break;
    assigned.push(words[at].slice(0, words[at].indexOf("=")));
  }
  return { words: words.slice(at), assigned };
}

function analyze(command: string): { leaves: Leaf[]; unknown: boolean; assignment: boolean } {
  const leaves: Leaf[] = [];
  let unknown = false;
  let assignment = false;
  for (const part of shellCommands(command)) {
    const { words, assigned } = withoutAssignments(part.words);
    const peeled = unwrap(words, 0);
    for (const leafWords of peeled.leaves) leaves.push(leafOf(leafWords, peeled.unknown || part.substitution, peeled.codeBearing, peeled.viaXargs));
    unknown ||= peeled.unknown || part.substitution;
    assignment ||= peeled.assignment || assigned.length > 0;
  }
  return { leaves, unknown, assignment };
}

/** Only flags that carry a write method or a body mean an HTTP write; a URL, header or output name never does. */
/** Case matters: curl's `-F` is a form upload and `-T` an upload, while `-f` (fail quietly) and `-t` are not writes. */
const HTTP_DATA_FLAGS = new Set(["-d", "--data", "--data-ascii", "--data-binary", "--data-raw", "--data-urlencode", "--json", "-F", "--form", "--form-string", "-T", "--upload-file", "--post-data", "--post-file"]);

const httpWrite = (l: Leaf): boolean => {
  const args = l.args;
  const valueOf = (flag: string): string | undefined => {
    const at = args.indexOf(flag);
    if (at >= 0) return args[at + 1];
    return args.find((a) => a.startsWith(`${flag}=`))?.slice(flag.length + 1);
  };
  const method = (valueOf("-X") ?? valueOf("--request") ?? valueOf("--method"))?.toLowerCase();
  if (method && HTTP_METHODS.has(method)) return true;
  if (args.some((a) => HTTP_DATA_FLAGS.has(a) || (a.startsWith("--") && HTTP_DATA_FLAGS.has(a.split("=")[0].toLowerCase())))) return true;
  if (l.exe === "http" || l.exe === "https") {
    const first = args.find((a) => !a.startsWith("-"));
    if (first && HTTP_METHODS.has(first.toLowerCase())) return true;
  }
  return false;
};

/** The one rule set, applied to a plain leaf: why it writes to a system outside this machine, or undefined. */
function matchLeaf(l: Leaf): string | undefined {
  // A client whose operation is renamed or supplied through its own config can hide the very write we refuse.
  if (l.exe === "git" && (l.args.some((a) => /^--config-env/.test(a) || /^-c$/i.test(a)) || l.significant[0] === "config") && l.args.some((a) => /alias\./i.test(a)))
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

/** Why a command writes to a system outside this machine, by its parsed commands or a script inside it, or undefined. */
function remoteWrite(command: string): string | undefined {
  const found = firstMatch(analyze(command).leaves);
  if (found) return found;
  // A script passed as one quoted word (`node -e "…git push…"`, `git config alias.p '!curl -X POST …'`) is read by
  // the raw patterns too. A plain word never is: a file named `mysql-update.test.mjs` is not a database write.
  const scripts = shellCommands(command).flatMap((c) => c.words.filter((w) => /\s/.test(w)));
  for (const text of scripts) {
    const hit = LOOSE_PATTERNS.find((r) => (typeof r.test === "function" ? r.test(text) : r.test.test(text)));
    if (hit) return hit.name;
  }
  return undefined;
}

/** Tools that act with the user's own logins: a database, a cloud, a cluster, a forge, a remote host. */
const REMOTE_TOOLS = new Set([...DB_CLIENTS, ...CLOUD, "nc", "ncat", "netcat", "socat", "telnet", "ftp", "kubectl", "helm", "terraform", "tofu", "pulumi", "gh", "glab", ...REMOTE_SHELL, "docker", "vault", "op", "heroku", "flyctl", "vercel", "netlify", "firebase", "wrangler"]);
/** Commands that change or remove the paths they name. `targets` says which of their arguments are written. */
const PATH_WRITERS: Record<string, "all" | "last"> = {
  rm: "all", rmdir: "all", unlink: "all", shred: "all", truncate: "all", touch: "all", mkdir: "all", tee: "all",
  chmod: "all", chown: "all", chgrp: "all", chflags: "all", xattr: "all", setfacl: "all",
  mv: "last", cp: "last", ln: "last", install: "last", rsync: "last", ditto: "last",
};
const INSTALL_VERBS = new Set(["install", "i", "add", "remove", "rm", "uninstall", "un", "ci", "update", "up", "upgrade", "link", "unlink", "prune", "dedupe"]);
const INSTALLERS = new Set(["npm", "pnpm", "yarn", "bun", "pip", "pip3", "pipx", "uv", "poetry", "gem", "cargo", "go", "brew", "apt", "apt-get", "dnf", "yum", "apk", "port", "composer"]);
const ELEVATE = new Set(["sudo", "doas", "su", "pkexec"]);
/** Executables whose presence as a peeled head is itself a question: elevation, remote, install, and the clients `matchLeaf` reads. */
const RISKY_HEADS = new Set([...ELEVATE, ...REMOTE_TOOLS, ...INSTALLERS, ...HTTP_CLIENTS, ...CLOUD, ...DB_CLIENTS, "git", "docker", "kubectl", "helm", "terraform", "tofu", "pulumi", "gh", "npm", "find", "tar"]);
/** Plain commands pb already judges by their own rules, plus innocuous heads a speculative peel must not misread (`echo sudo`): an unknown executor is only one whose head is in neither set. */
const SAFE_HEADS = new Set(["echo", "printf", "true", "false", "test", "[", "which", "type", "whereis", "whoami", "hostname", "date", "pwd", "cat", "head", "tail", "wc", "ls", "stat", "file", "sleep", "yes", "id", "uname", "printenv", "basename", "dirname", "realpath", "readlink", "base64", "tr", "cut", "sort", "uniq", "grep", "rg", "fd", "sha256sum", "md5sum", "cd", "pushd", "export", "local", "readonly", "declare", "shift", "read", "set", "unset", "history", "jobs", "fg", "bg", "wait", "kill"]);
const KNOWN_HEADS = new Set([...WRAPPERS, ...SHELLS, ...CODE_RUNNERS, ...RISKY_HEADS, ...SAFE_HEADS, ...Object.keys(PATH_WRITERS)]);
/** git verbs that change the working tree, the index or refs: uncommitted work in that repository can be lost. */
const GIT_TREE_VERBS = new Set(["checkout", "switch", "reset", "clean", "stash", "restore", "rm", "mv", "commit", "merge", "rebase", "pull", "cherry-pick", "revert", "am", "apply", "worktree", "gc", "prune", "branch", "tag", "update-ref", "update-index", "read-tree", "checkout-index"]);
/** Their read-only forms, which change nothing. */
const GIT_READS: Record<string, (rest: string[]) => boolean> = {
  stash: (rest) => rest[0] === "list" || rest[0] === "show",
  worktree: (rest) => rest[0] === "list",
  branch: (rest) => !rest.some((a) => /^-(?:[a-zA-Z]*[dDmMcCf]|-delete|-move|-copy|-force|-set-upstream-to|-unset-upstream|-edit-description)/.test(a)) && rest.every((a) => a.startsWith("-")),
  tag: (rest) => rest.length === 0 || rest.some((a) => a === "-l" || a === "--list"),
  apply: (rest) => rest.some((a) => a === "--check" || a === "--stat" || a === "--numstat" || a === "--summary") && !rest.includes("--apply"),
};

/** The files `sed -i` or `perl -i` rewrites in place, or undefined when the command doesn't edit in place. */
function inPlaceFiles(exe: string, words: string[]): string[] | undefined {
  const isSed = exe === "sed" || exe === "gsed";
  if (!isSed && exe !== "perl") return undefined;
  const flags = words.filter((w) => w.startsWith("-") && !w.startsWith("--"));
  if (!flags.some((w) => /^-[A-Za-z]*i/.test(w)) && !words.some((w) => w.startsWith("--in-place"))) return undefined;
  const operands: string[] = [];
  let scriptGiven = false;
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    // BSD sed takes the backup suffix as its own word: `sed -i '' …`.
    if (isSed && w === "-i" && words[i + 1] === "") i++;
    else if (isSed ? ["-e", "-f", "--expression", "--file"].includes(w) : /^-[A-Za-z]*[eE]$/.test(w)) {
      scriptGiven = true;
      i++;
    } else if (/^--(?:expression|file)=/.test(w) || (!isSed && /^-[A-Za-z]*[eE]./.test(w))) scriptGiven = true;
    else if (!w.startsWith("-")) operands.push(w);
  }
  return scriptGiven ? operands : operands.slice(1);
}
/** Where logins live: reading them would put a secret into the model's context and its saved transcript. */
const CREDENTIAL_PATH = /(?:^|[/=~])\.(?:ssh|aws|azure|kube|gnupg|docker|netrc|npmrc|pypirc|pgpass|git-credentials|config\/(?:gh|gcloud|hub|op))(?:\/|$)|(?:^|\/)\.env(?:\.[\w.-]+)?$/;

export interface RiskContext {
  /** the directory the command starts in */
  cwd: string;
  /**
   * whether a path (absolute, links followed by the caller) may be changed without asking; "sandboxed" when the
   * command runs inside an OS boundary that decides where its writes may land, so no write target is a question
   */
  writable: ((absolute: string) => boolean) | "sandboxed";
  /** ask before installing or removing packages (they land outside a scratch copy, or in a shared install) */
  installs: boolean;
  /** ask before naming a credential file (a session whose transcript is kept apart may say no) */
  credentials: boolean;
  /**
   * The environment the command runs with, for callers that have one. Write targets are no longer resolved
   * through it: a `$NAME` or a leading `~` in a target is a place pb can't read, and is asked about.
   */
  env?: Readonly<Record<string, string | undefined>>;
}

export interface Risk {
  /** why the human is asked, in words */
  reason: string;
  /** the command acts with the user's logins: approving it means running it with them */
  needsLogins: boolean;
}

/**
 * The one wording for a change to a path this session may not change: what a shell writes and what a file tool
 * writes are put to the human alike. The path is model-written text the human will read, so it is shown as one
 * plain line even when a filename holds a newline or a control character.
 */
export const outsideRisk = (target: string): Risk => ({ reason: `a change to ${safeLine(target)}, outside what this session may change`, needsLogins: false });

const BRACE_EXPANSION = /\{[^{}]*(?:,|\.\.)[^{}]*\}/;

/**
 * A write target as an absolute path with `..` and `.` kept raw, for the landing walk: the kernel applies `..`
 * after following each link, so cancelling it here would judge a file the write never reaches. A relative
 * target is read against the directory the command starts in — pb does not track `cd` — and nothing is
 * resolved on paper.
 */
const rawAbsoluteFrom = (cwd: string, p: string): string => (p.startsWith("/") ? p : `${cwd}/${p}`);

/** A command's words without its redirections: each `<`/`>` run, and the word it points at. */
function withoutRedirects(words: string[]): string[] {
  const out: string[] = [];
  for (let at = 0; at < words.length; at++) {
    if (words[at] !== "<" && words[at] !== ">") {
      out.push(words[at]);
      continue;
    }
    while (words[at + 1] === "<" || words[at + 1] === ">") at++;
    at++;
  }
  return out;
}

/**
 * Whether a shell command must be put to the human before it runs, and why; undefined runs it. Most commands run:
 * pipes, `&&`, heredocs, interpreters and the project's own scripts. The human is asked before a write to a system
 * outside this machine, a command that acts with the user's logins, a change to a path the caller may not write,
 * an install, privilege elevation, a script piped into a shell, or a credential file. A heuristic over shell
 * text, never a sandbox: it names the obvious so the human sees it, and everything else stays the caller's trust.
 */
export function commandRisk(command: string, o: RiskContext): Risk | undefined {
  if (hasHiddenControl(command)) return { reason: "a command with hidden or control characters", needsLogins: false };
  const remote = remoteWrite(command);
  if (remote) return { reason: remote, needsLogins: true };
  const parts = shellCommands(command);
  // Pb does not track where a `cd` leaves the command: after one, the directory is unknown, so every relative
  // write target later in this command is a question instead of the in-repo path a stale base would make of
  // it; an absolute target is still judged where it lands. (On a machine with a working OS sandbox none of
  // this is read at all — the kernel decides writes, and only the non-write risks above and below ask.)
  let dirKnown = true;
  // Every name assigned so far in this invocation, in order — leading assignments, `env` prefixes and
  // export-family commands alike: the git-environment and credential-restore rules read it as of each leaf.
  const assignedNames = new Set<string>();
  for (const part of parts) {
    const { words, assigned } = withoutAssignments(part.words);
    for (const n of assigned) assignedNames.add(n);
    const peeled = unwrap(words, 0);
    for (const n of peeled.assignedNames) assignedNames.add(n);
    // Git reads its config, credentials and target repository from these, however they were assigned earlier
    // in the invocation: what it then does can't be read here.
    if ([...assignedNames].some((n) => /^(?:GIT_(?:CONFIG|DIR|WORK_TREE|SSH|ASKPASS|EXEC_PATH|PROXY)|SSH_ASKPASS)/.test(n))) return { reason: "git configured from the environment", needsLogins: true };
    if (peeled.elevated || ELEVATE.has(exeOf(words))) return { reason: "a command run with elevated privileges", needsLogins: false };
    // An `env --chdir` in the chain changes the directory before the command runs: unknown from here on.
    if (peeled.chdir !== undefined) dirKnown = false;
    for (const leafWords of peeled.leaves) {
      const leaf = leafOf(leafWords, peeled.unknown, peeled.codeBearing, peeled.viaXargs);
      const { exe, args } = leaf;
      if (/[$`]/.test(leaf.rawExe)) return { reason: "a command whose name pb can't read from its text", needsLogins: false };
      if (exe === "cd" || exe === "pushd" || exe === "popd") {
        dirKnown = false;
        continue;
      }
      if (["export", "declare", "local", "readonly", "typeset"].includes(exe)) {
        for (const a of args) {
          const m = /^([A-Za-z_][A-Za-z0-9_]*)(?:=|$)/.exec(a);
          if (m) assignedNames.add(m[1]);
        }
      }
      // A shell reading its script from stdin (`curl … | sh`, `bash <<'EOF'`, `sh < x`) runs code no line shows. A
      // redirection and its target are not a script file, so they are set aside before looking for one.
      if (SHELLS.has(exe) && !withoutRedirects(args).some((a) => a === "-c" || !a.startsWith("-"))) return { reason: "a script piped into a shell", needsLogins: false };
      // Elevation is judged on the peeled leaf as well as the command's first word: `env`/`timeout`/`command`
      // around a `sudo` must not launder it, in either mode.
      if (ELEVATE.has(exe)) return { reason: "a command run with elevated privileges", needsLogins: false };
      if (REMOTE_TOOLS.has(exe)) return { reason: `${exe}, which acts with your logins`, needsLogins: true };
      // A verb or method supplied by a variable or substitution (`git $x`, `curl -X $(…)`) could be a write.
      if ((exe === "git" || HTTP_CLIENTS.has(exe)) && (part.substitution || leafWords.some((w) => /[$`]/.test(w)))) return { reason: `${exe} with arguments pb can't read from the command's text`, needsLogins: true };
      if (INSTALLERS.has(exe) && o.installs && args.some((a) => INSTALL_VERBS.has(a))) return { reason: `${exe} changing installed packages`, needsLogins: false };
      if (o.credentials) {
        const secret = args.find((a) => CREDENTIAL_PATH.test(a));
        if (secret) return { reason: `a read of ${secret}, which holds credentials`, needsLogins: false };
        // Re-exporting over pb_try's scrub prefix restores exactly what it removed, logins included: that
        // choice is the human's ("with my logins"), never the command's to make silently.
        if ([...assignedNames].some((n) => n === "HOME" || isScrubbedName(n))) return { reason: "a command that restores its own credentials or home, which pb_try scrubbed", needsLogins: true };
      }
      // A wrapper chain pb could not finish reading (too deep, or an unknown executor around a known risky
      // command): asked about by name, after every rule that could name it precisely has had its say, and
      // in both modes — a sandbox contains writes, not elevation or remote reach.
      if (leaf.unknown && !part.substitution) return { reason: `a command hidden behind ${exe}, a wrapper pb can't read`, needsLogins: false };
      // Inside an OS boundary a write lands where the kernel lets it, whatever the text says: nothing to read here.
      const writable = o.writable;
      if (writable === "sandboxed") continue;
      const writes = PATH_WRITERS[exe];
      if (writes && leaf.viaXargs) return { reason: `${exe} on paths read from its input`, needsLogins: false };
      const operands = args.filter((a) => !a.startsWith("-"));
      const targets = writes === "all" ? operands : writes === "last" ? operands.slice(-1) : [];
      if (exe === "dd") targets.push(...args.filter((a) => a.startsWith("of=")).map((a) => a.slice(3)));
      // find's own words: its long single-dash options are not short-flag clusters. The search roots come first.
      if (exe === "find" && leafWords.includes("-delete")) targets.push(...leafWords.slice(1, Math.max(1, leafWords.findIndex((w, at) => at > 0 && /^[-(!]/.test(w)))));
      if (exe === "git") {
        const at = args.findIndex((a) => a === "-C" || a === "--git-dir" || a === "--work-tree");
        if (at >= 0 && args[at + 1]) targets.push(args[at + 1]);
        for (const a of args) if (/^--(?:git-dir|work-tree)=/.test(a)) targets.push(a.slice(a.indexOf("=") + 1));
        // A verb that rewrites the worktree, index or refs changes the repository it runs in (`-C`'s, already
        // named, or the current directory's): uncommitted work there is not the command's to discard.
        const verbAt = leaf.significant.findIndex((w) => !w.includes("="));
        const verb = leaf.significant[verbAt];
        if (verb && GIT_TREE_VERBS.has(verb) && !GIT_READS[verb]?.(args.slice(args.findIndex((a) => a.toLowerCase() === verb) + 1)) && at < 0) targets.push(".");
      }
      // Extraction writes into its destination — the directory it names, else where the command stands — and
      // `cp`/`mv` & kin write into their target directory, not onto their last operand.
      const valueAfter = (flag: string): string | undefined => {
        const at = args.indexOf(flag);
        return at >= 0 ? args[at + 1] : undefined;
      };
      if (["cp", "mv", "ln", "install"].includes(exe)) {
        const dir = valueAfter("-t") ?? args.find((a) => a.startsWith("--target-directory="))?.slice("--target-directory=".length) ?? valueAfter("--target-directory");
        if (dir) targets.push(dir);
      }
      if (exe === "tar" && (args.includes("-x") || args.includes("--extract") || /^[a-z]*x[a-z]*$/.test(args[0] ?? ""))) targets.push(valueAfter("-C") ?? ".");
      if (exe === "unzip") targets.push(valueAfter("-d") ?? ".");
      if (exe === "7z" && ["x", "e"].includes(leaf.significant[0] ?? "")) targets.push(valueAfter("-o") ?? ".");
      if (exe === "cpio" && (args.includes("-i") || args.includes("--extract")))
        targets.push(args.find((a) => a.startsWith("--directory="))?.slice("--directory=".length) ?? valueAfter("-D") ?? ".");
      if (exe === "patch" && !args.includes("--dry-run")) {
        const files = args.filter((a, i) => !a.startsWith("-") && args[i - 1] !== "-p" && args[i - 1] !== "--strip");
        targets.push(...(files.length ? files : ["."]));
      }
      if (exe === "git" && leaf.significant[0] === "apply" && !args.some((a) => ["--check", "--stat", "--numstat", "--summary"].includes(a)))
        targets.push(args.find((a) => a.startsWith("--directory="))?.slice("--directory=".length) ?? ".");
      targets.push(...(inPlaceFiles(exe, leafWords.slice(1)) ?? []));
      // Output redirection: the word after `>` is a file the command writes.
      leafWords.forEach((w, at) => {
        if (w === ">" && leafWords[at + 1] && leafWords[at + 1] !== ">" && !/^\d*-?$/.test(leafWords[at + 1])) targets.push(leafWords[at + 1]);
      });
      // A target spelled with a variable, a substitution, a leading `~` or a brace expansion names a place pb
      // can't read from the text (`rm -rf "$HOME/x"`, `cp a $(pwd)/../b`, `~/f`, `{/tmp/a,/home/u}`) — pb no
      // longer resolves any of them, so each is a question. So is a relative target after a `cd` it doesn't
      // track; an absolute target is still judged where it lands.
      const unreadableTarget = (t: string): boolean => /[$`]/.test(t) || t.startsWith("~") || BRACE_EXPANSION.test(t) || (!dirKnown && !t.startsWith("/"));
      const landings = targets.map((t) => (unreadableTarget(t) ? undefined : rawAbsoluteFrom(o.cwd, t)));
      const unreadable = landings.includes(undefined) || (part.substitution && (writes !== undefined || targets.length > 0 || leafWords.at(-1) === ">"));
      if (unreadable) return { reason: "a change to a path pb can't read from the command's text", needsLogins: false };
      const outside = targets[landings.findIndex((l) => !writable(l!))];
      if (outside) return outsideRisk(outside);
    }
  }
  return undefined;
}

/**
 * The human's answers about commands, so one decision is never asked twice: the same command for the same reason
 * in the same scope (a session, a run) gets the answer already given. A question nobody answered (no UI, a
 * dismissed dialog) is not remembered. Concurrent identical questions share one dialog.
 */
export class Decisions {
  readonly #answers = new Map<string, Promise<string | undefined>>();

  decide(scope: string, risk: Risk, command: string, ask: () => Promise<string | undefined>): Promise<string | undefined> {
    const key = `${scope}\0${risk.reason}\0${command}`;
    const known = this.#answers.get(key);
    if (known) return known;
    const answer = ask().then((choice) => {
      if (choice === undefined) this.#answers.delete(key);
      return choice;
    }, () => {
      this.#answers.delete(key);
      return undefined;
    });
    this.#answers.set(key, answer);
    return answer;
  }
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
  "DATABASE_URL", "*_DATABASE_URL", "*CONNECTION_STRING*", "GNUPGHOME", "DB_URL", "PGHOST", "PGHOSTADDR", "PGUSER", "PGPASSWORD", "PGDATABASE", "PGSERVICE", "PGSSLKEY",
  "MYSQL_HOST", "MYSQL_PWD", "MYSQL_ROOT_PASSWORD", "MONGO_URL", "MONGODB_URI", "MONGODB_PASSWORD", "REDIS_URL", "REDIS_PASSWORD",
  "DATABASE_PASSWORD", "DB_PASSWORD", "GH_ENTERPRISE_TOKEN", "NPM_CONFIG_TOKEN", "SLACK_SIGNING_SECRET",
  "AWS_*", "AZURE_*", "GOOGLE_APPLICATION_CREDENTIALS", "CLOUDSDK_*", "KUBECONFIG", "SSH_AUTH_SOCK", "VAULT_TOKEN", "GH_TOKEN", "GITHUB_TOKEN", "NPM_TOKEN",
  // git: config injection, ssh/credential helpers, worktree/gitdir overrides, safe.directory, namespace.
  "GIT_*", "SSH_*", "GIT_DIR", "GIT_WORK_TREE", "GIT_NAMESPACE", "GIT_CONFIG_*", "GIT_SSH*", "GIT_ASKPASS", "SSH_ASKPASS", "GIT_PROXY_COMMAND", "GIT_CREDENTIAL_HELPER", "GIT_TERMINAL_PROMPT",
  // registries / package managers / CI: alternate index, auth, userconfig.
  "NPM_CONFIG_*", "NPM_*", "PIP_*", "PIPX_*", "UV_*", "POETRY_*", "CAAS_*", "CARGO_*", "GOPROXY", "GONOPROXY", "GONOSUMDB", "GONOSUMCHECK", "GOPRIVATE", "GOFLAGS", "GO111MODULE",
  // Dynamic-linker injection into every process the shell starts.
  "LD_PRELOAD", "DYLD_*",
  // session / harness: the trier must not re-enter pb or re-target the model.
  "PI_PB_*",
  // Model-provider keys: a trier could print its own environment into the answer and the saved transcript.
  "*_API_KEY", "*_AUTH_TOKEN", "*_OAUTH_TOKEN", "*_ACCESS_KEY", "API_KEY", "AUTH_TOKEN", "HF_TOKEN", "HUGGING_FACE_HUB_TOKEN", "ANTHROPIC_*", "CLAUDE_*", "OPENAI_*", "OPENROUTER_*", "GEMINI_*", "GROQ_*",
];

/** Credential files the common tools fall back to, pointed at nothing so an unset variable doesn't lead to them. */
const NEUTRALIZED_FILES = ["KUBECONFIG", "AWS_CONFIG_FILE", "AWS_SHARED_CREDENTIALS_FILE", "PGPASSFILE", "PGSERVICEFILE", "CLOUDSDK_CONFIG", "DOCKER_CONFIG"];

/** Where those tools look inside a fresh, empty private home, so a file-backed login cannot reach the real one. */
const PRIVATE_CONFIG_FILES: Record<string, string> = {
  KUBECONFIG: ".kube/config",
  AWS_CONFIG_FILE: ".aws/config",
  AWS_SHARED_CREDENTIALS_FILE: ".aws/credentials",
  PGPASSFILE: ".pgpass",
  PGSERVICEFILE: ".pg_service.conf",
  CLOUDSDK_CONFIG: ".config/gcloud",
  DOCKER_CONFIG: ".docker",
};

/** Case-insensitive: a credential under a lowercase name (`database_url`) is the same credential. */
const envMatches = (name: string, pattern: string): boolean => {
  const n = name.toLowerCase();
  const p = pattern.toLowerCase();
  return p.endsWith("*") && p.startsWith("*") ? n.includes(p.slice(1, -1)) : p.endsWith("*") ? n.startsWith(p.slice(0, -1)) : p.startsWith("*") ? n.endsWith(p.slice(1)) : n === p;
};

const SECRET_NAME = /(?:PASS|PWD|SECRET|TOKEN|KEY|CREDENTIAL|PRIVATE|AUTH|GIT_SSH|GIT_ASKPASS|GIT_CONFIG|SSH_ASKPASS)/i;

/** Whether the scrub would remove or redirect this name: the one predicate both the scrub and the restore rule read, so they cannot drift. */
const isScrubbedName = (name: string, also: readonly string[] = []): boolean =>
  SECRET_NAME.test(name) || NEUTRALIZED_FILES.includes(name) || [...DROPPED_ENV, ...also].some((p) => envMatches(name, p));

/**
 * The shell prefix that runs a command without the credentials above (`also` adds names). With `privateHome`,
 * tools that read config files instead of tokens are redirected into that empty directory as well: unsetting
 * a variable is no use when `gh auth token` or `git` can find the real login on disk. Pi's own process keeps
 * its model keys: only the model's shell loses them. POSIX syntax: Pi's bash tool spawns sh everywhere.
 */
export function scrubPrefix(env: Record<string, string | undefined>, also: string[] = [], privateHome?: string): string {
  const { unset, set } = scrub(env, also, privateHome);
  return `${unset.length ? `unset ${unset.join(" ")}; ` : ""}export ${Object.entries(set).map(([n, v]) => `${n}=${v === "/dev/null" ? v : shellQuote(v)}`).join(" ")}; `;
}

/** The environment a command sees behind `scrubPrefix`, so the guard judges it as it will run. */
export function scrubbedEnv(env: Record<string, string | undefined>, also: string[] = [], privateHome?: string): Record<string, string | undefined> {
  const { unset, set } = scrub(env, also, privateHome);
  const out = { ...env, ...set };
  for (const n of unset) delete out[n];
  return out;
}

function scrub(env: Record<string, string | undefined>, also: string[], privateHome: string | undefined): { unset: string[]; set: Record<string, string> } {
  // A fixed list always lags real environments; any name that says it holds a secret goes too.
  const unset = Object.keys(env).filter((n) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(n) && isScrubbedName(n, also)).sort();
  const set: Record<string, string> = privateHome
    ? {
        HOME: privateHome,
        XDG_CONFIG_HOME: `${privateHome}/.config`,
        GH_CONFIG_DIR: `${privateHome}/.config/gh`,
        NPM_CONFIG_USERCONFIG: `${privateHome}/.npmrc`,
        ...Object.fromEntries(NEUTRALIZED_FILES.map((n) => [n, `${privateHome}/${PRIVATE_CONFIG_FILES[n]}`])),
      }
    : Object.fromEntries(NEUTRALIZED_FILES.map((n) => [n, "/dev/null"]));
  return { unset, set };
}

/* ---------------------------------------- pb_try's sandbox ---------------------------------------- */

/**
 * An OS boundary around one shell command: it may write only under `writable`, and never under `protect` (which
 * wins, so a real repository inside the temp directory stays out of reach). Reads and the network are left alone:
 * the credential scrub is what keeps a command from acting as the user. macOS has `sandbox-exec`, Linux `bwrap`.
 */
export interface Sandbox {
  kind: "sandbox-exec" | "bwrap";
  /** absolute, links resolved */
  writable: string[];
  /** absolute, links resolved; existing paths only (bwrap mounts them) */
  protect: string[];
}

const sbplString = (p: string) => `"${p.replace(/[\\"]/g, (c) => `\\${c}`)}"`;
const DEVICES = ['(literal "/dev/null")', '(literal "/dev/zero")', '(literal "/dev/tty")', '(regex #"^/dev/fd/")', '(regex #"^/dev/ttys")', '(literal "/dev/dtracehelper")'];

/** `command` as Pi's bash will run it, inside the sandbox. */
export function sandboxCommand(command: string, s: Sandbox): string {
  if (s.kind === "sandbox-exec") {
    const profile = [
      "(version 1)",
      "(allow default)",
      "(deny file-write*)",
      `(allow file-write* ${[...s.writable.map((p) => `(subpath ${sbplString(p)})`), ...DEVICES].join(" ")})`,
      ...(s.protect.length ? [`(deny file-write* ${s.protect.map((p) => `(subpath ${sbplString(p)})`).join(" ")})`] : []),
    ].join("");
    return `/usr/bin/sandbox-exec -p ${shellQuote(profile)} /bin/bash -c ${shellQuote(command)}`;
  }
  const args = ["bwrap", "--die-with-parent", "--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", ...s.writable.flatMap((p) => ["--bind", p, p]), ...s.protect.flatMap((p) => ["--ro-bind", p, p]), "--", "/bin/bash", "-c", command];
  return args.map(shellQuote).join(" ");
}

/** What Pi's bash says when its timeout fires. */
export const TIMED_OUT = /Command timed out after (\d+) seconds/;
