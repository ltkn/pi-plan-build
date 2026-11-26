/**
 * Test results read from the runner's own report instead of its console: JUnit XML (Surefire, Failsafe,
 * Gradle, pytest's --junitxml) and vitest's JSON reporter. The gate hands the builder each failing test's
 * name, assertion message and first stack frame in the project's code: one compact message, so one turn can
 * fix every failure. A runner pb can't read falls back to the console output.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { packageScript } from "./manifest.ts";
import { shellQuote } from "./shell-rules.ts";

export interface TestFailure {
  name: string;
  message: string;
  at?: string;
}

export interface TestReport {
  passed: string[];
  failures: TestFailure[];
}

const ENTITIES: Record<string, string> = { lt: "<", gt: ">", amp: "&", quot: '"', apos: "'" };
const decode = (s: string) => s.replace(/&(lt|gt|amp|quot|apos|#\d+|#x[0-9a-f]+);/gi, (m, e: string) => (e[0] === "#" ? String.fromCodePoint(e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : Number(e.slice(1))) : (ENTITIES[e.toLowerCase()] ?? m)));
const attributes = (s: string) => Object.fromEntries([...s.matchAll(/([\w:-]+)="([^"]*)"/g)].map((m) => [m[1], decode(m[2])]));

/** Stack frames of test frameworks and runtimes: never the place a failure is in the project's code. */
const FRAMEWORK_FRAME = /\bat (?:java\.|javax\.|jdk\.|sun\.|org\.junit|org\.opentest4j|org\.assertj|org\.hamcrest|org\.mockito|org\.springframework|org\.apache|kotlin\.|scala\.|worker\.org\.gradle|org\.gradle)/;

const firstLine = (s: string) => s.split("\n").map((l) => l.trim()).find(Boolean) ?? "";

/** A JUnit XML report: every testcase, with a failure or error as its message and first project frame. */
export function parseJUnitXml(xml: string): TestReport {
  const report: TestReport = { passed: [], failures: [] };
  for (const m of xml.matchAll(/<testcase\b([^>]*?)(?:\/>|>([\s\S]*?)<\/testcase>)/g)) {
    const a = attributes(m[1]);
    const name = [a.classname, a.name].filter(Boolean).join(".");
    const body = m[2] ?? "";
    if (/<skipped\b/.test(body)) continue;
    const failure = body.match(/<(failure|error)\b([^>]*?)(?:\/>|>([\s\S]*?)<\/\1>)/);
    if (!failure) {
      report.passed.push(name);
      continue;
    }
    const fa = attributes(failure[2]);
    const text = decode(failure[3] ?? "");
    const frame = text.split("\n").find((l) => /^\s*at\s/.test(l) && !FRAMEWORK_FRAME.test(l));
    report.failures.push({ name, message: firstLine(fa.message ?? "") || firstLine(text) || fa.type || failure[1], ...(frame ? { at: frame.trim().replace(/^at\s+/, "") } : {}) });
  }
  return report;
}

/** vitest's JSON reporter output. */
export function parseVitestJson(json: string, root: string): TestReport {
  const report: TestReport = { passed: [], failures: [] };
  let data: unknown;
  try {
    data = JSON.parse(json);
  } catch {
    return report;
  }
  const files = (data as { testResults?: unknown }).testResults;
  if (!Array.isArray(files)) return report;
  for (const file of files) {
    const results = (file as { assertionResults?: unknown }).assertionResults;
    if (!Array.isArray(results)) continue;
    for (const r of results as { fullName?: string; title?: string; status?: string; failureMessages?: string[] }[]) {
      const name = r.fullName ?? r.title ?? "";
      if (r.status === "passed") report.passed.push(name);
      else if (r.status === "failed") {
        const text = (r.failureMessages ?? []).join("\n");
        const frame = text.split("\n").find((l) => l.includes(root) && !l.includes("node_modules"));
        report.failures.push({ name, message: firstLine(text), ...(frame ? { at: frame.trim().replace(/^at\s+/, "").split(`${root}${path.sep}`).join("") } : {}) });
      }
    }
  }
  return report;
}

export const mergeReports = (reports: TestReport[]): TestReport => ({ passed: reports.flatMap((r) => r.passed), failures: reports.flatMap((r) => r.failures) });

/** Where JUnit-writing build tools put their reports, below a repository root (bounded depth). */
const REPORT_DIRS = new Set(["surefire-reports", "failsafe-reports", "test-results"]);
const SKIP_DIRS = new Set(["node_modules", ".git", ".pi", "src"]);

function junitFilesSince(root: string, sinceMs: number, depth = 5): string[] {
  const out: string[] = [];
  const walk = (dir: string, left: number, inReports: boolean) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (SKIP_DIRS.has(e.name) || left <= 0) continue;
        walk(p, left - 1, inReports || REPORT_DIRS.has(e.name));
      } else if (inReports && e.isFile() && e.name.endsWith(".xml")) {
        try {
          if (fs.statSync(p).mtimeMs >= sinceMs) out.push(p);
        } catch {
          // gone meanwhile
        }
      }
    }
  };
  walk(root, depth, false);
  return out.slice(0, 500);
}

const readCapped = (file: string) => {
  try {
    const stat = fs.statSync(file);
    return stat.isFile() && stat.size <= 20 * 1024 * 1024 ? fs.readFileSync(file, "utf8") : "";
  } catch {
    return "";
  }
};

/**
 * A test command set up to leave a report pb can read: vitest and pytest get a reporter flag pointing at a
 * private file; JUnit-writing build tools (Maven, Gradle) are read from their report folders afterwards.
 */
export function withReport(command: string, root: string): { command: string; read: (sinceMs: number) => TestReport | undefined; cleanup: () => void } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pb-report-"));
  const file = path.join(dir, "report");
  const cleanup = () => fs.rmSync(dir, { recursive: true, force: true });
  const usesVitest = /\bvitest\b/.test(command) || (/^npm (?:run )?test\b/.test(command.trim()) && /\bvitest\b/.test(packageScript(root, "test") ?? ""));
  if (usesVitest) {
    const flags = `--reporter=default --reporter=json --outputFile.json=${shellQuote(`${file}.json`)}`;
    const wrapped = /\bvitest\b/.test(command) ? `${command} ${flags}` : `${command} -- ${flags}`;
    return { command: wrapped, read: () => (fs.existsSync(`${file}.json`) ? parseVitestJson(readCapped(`${file}.json`), root) : undefined), cleanup };
  }
  if (/\bpytest\b/.test(command)) {
    return { command: `${command} --junitxml=${shellQuote(`${file}.xml`)}`, read: () => (fs.existsSync(`${file}.xml`) ? parseJUnitXml(readCapped(`${file}.xml`)) : undefined), cleanup };
  }
  return {
    command,
    read: (sinceMs) => {
      const files = junitFilesSince(root, sinceMs);
      return files.length ? mergeReports(files.map((f) => parseJUnitXml(readCapped(f)))) : undefined;
    },
    cleanup,
  };
}

/** Failures as the builder reads them: one line each, capped. */
export function failureLines(failures: TestFailure[], limit = 30): string[] {
  const lines = failures.slice(0, limit).map((f) => `  - ${f.name}: ${f.message.slice(0, 300)}${f.at ? ` (at ${f.at})` : ""}`);
  return failures.length > limit ? [...lines, `  - … and ${failures.length - limit} more`] : lines;
}
