/**
 * The rules pb applies to shell commands, in one place. Pure: no Pi, no I/O.
 *
 * - A model-written test command that chains shells or reaches the network is never run without the human.
 * - While planning, a command that writes to a system outside this machine is refused (a heuristic: a script
 *   can still do anything, so this is a guard against the obvious, not a sandbox).
 * - How long a build session's shell command may run.
 */

/** A command that chains shells, substitutes, redirects or reaches the network: it needs the human's eyes. */
export function suspiciousCommand(command: string): boolean {
  const c = command.trim();
  if (/[;`$<>|\n]/.test(c)) return true;
  if (/&/.test(c)) return true;
  return /\b(curl|wget)\b/.test(c);
}

/**
 * The simple commands a shell line runs, split at `&&`, `||`, `;`, `|`, `&`, new lines, parentheses and
 * backticks outside quotes, so one command's flags are never read as another's (`curl … && unzip -d dir`).
 */
function simpleCommands(command: string): string[] {
  const out: string[] = [];
  let current = "";
  let quote: string | undefined;
  for (let i = 0; i < command.length; i++) {
    const c = command[i];
    if (quote) {
      if (c === "\\" && quote === '"' && i + 1 < command.length) {
        current += c + command[++i];
        continue;
      }
      if (c === quote) quote = undefined;
      current += c;
    } else if (c === "'" || c === '"') {
      quote = c;
      current += c;
    } else if (c === "\\" && i + 1 < command.length) {
      current += c + command[++i];
    } else if (";|&\n()`".includes(c)) {
      if (current.trim()) out.push(current.trim());
      current = "";
    } else current += c;
  }
  if (current.trim()) out.push(current.trim());
  return out;
}

/** An HTTP client run with a method or a body that changes something, the client being a word of its own. */
const HTTP_WRITE =
  /(?:^|[\s(`"'=])(?:[^\s(`"'=]*\/)?(?:curl|wget|xh|http|https)(?=\s|$)[\s\S]*?(?:\s-[A-Za-z]*X\s*(?:POST|PUT|PATCH|DELETE)\b|\s--request[=\s]+(?:POST|PUT|PATCH|DELETE)\b|\s(?:-[A-Za-z]*[dFT]|--data\S*|--json|--form\S*|--upload-file|--post-data|--post-file)(?=[\s=,'"@]|$)|\s--method[=\s]+(?:POST|PUT|PATCH|DELETE)\b|\s(?:POST|PUT|PATCH|DELETE)(?=\s|$))/i;

const REMOTE_WRITES: { name: string; test: RegExp | ((command: string) => boolean) }[] = [
  { name: "a write through a database client", test: /\b(psql|mysql|mariadb|mongo|mongosh|redis-cli|cqlsh|clickhouse-client|sqlcmd)\b[\s\S]*\b(insert|update|delete|drop|truncate|alter|grant|revoke|create|merge|upsert|replace|copy|flushall|flushdb|del|set)\b/i },
  { name: "a script fed to a database client", test: /\b(psql|mysql|mariadb|mongosh|sqlcmd)\b[\s\S]*(\s-f\s|\s--file[=\s]|<)/i },
  { name: "a change to a Kubernetes cluster", test: /\bkubectl\s+(?:\S+\s+)*?(delete|apply|create|replace|patch|edit|scale|rollout|exec|cp|drain|cordon|uncordon|taint|label|annotate|set|run|expose|autoscale)\b/ },
  { name: "a Helm release change", test: /\bhelm\s+(install|upgrade|uninstall|delete|rollback)\b/ },
  { name: "an infrastructure change", test: /\b(terraform|tofu|pulumi)\s+(apply|destroy|import|taint|up|state\s+(rm|mv|push))\b/ },
  { name: "a cloud write", test: /\b(aws|gcloud|az)\b[\s\S]*\b(delete|remove|rm|put|create|update|modify|terminate|deploy|invoke|run-instances|cp|mv|sync|set)\b/ },
  { name: "an HTTP request that changes something", test: (command) => simpleCommands(command).some((c) => HTTP_WRITE.test(c)) },
  { name: "a remote shell or copy", test: /(^|[\s;&|(])(ssh|scp|sftp|rsync)\s/ },
  { name: "a push", test: /\bgit\s+push\b|\bdocker\s+push\b|\bnpm\s+publish\b|\bgh\s+(pr\s+merge|release\s+create|repo\s+delete)\b/ },
];

/** Why planning may not run this command (it would write to a system outside this machine), or undefined. */
export function remoteWriteRefusal(command: string): string | undefined {
  return REMOTE_WRITES.find((r) => (typeof r.test === "function" ? r.test(command) : r.test.test(command)))?.name;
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
  return gateCommands
    .map(squash)
    .filter(Boolean)
    .some((g) => c === g || c.startsWith(`${g} `));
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
