/**
 * A repository's own commands, detected from its manifests or set in config: format, build, test, lint and
 * analyzers. pb never installs a tool: what the project doesn't have is "not configured", never a pass.
 */
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { type CommandSetting, type Config, repoCommands } from "./config.ts";
import { dependencyNames, packageScript, readJsonManifest, readManifest } from "./manifest.ts";
import { shellQuote } from "./shell-rules.ts";

export interface StackCommands {
  build: string | null;
  test: string | null;
  lint: string | null;
  /** the commands that format (and lint-fix) these files, empty when the repository has no formatter */
  formatFor: (files: string[]) => string[];
  /** the analyzer commands for these changed files */
  analyzersFor: (files: string[]) => { name: string; command: string }[];
}

const toolCache = new Map<string, boolean>();

/** Whether a tool is on PATH; asked once per process. */
function hasTool(name: string): boolean {
  if (!toolCache.has(name)) toolCache.set(name, spawnSync("sh", ["-c", `command -v ${shellQuote(name)}`], { stdio: "ignore" }).status === 0);
  return toolCache.get(name)!;
}

const words = (files: string[]) => files.map(shellQuote).join(" ");
const byExtension = (files: string[], re: RegExp) => files.filter((f) => re.test(f));

function detectBuild(root: string): string | null {
  const has = (f: string) => fs.existsSync(path.join(root, f));
  if (has("pom.xml")) return `${has("mvnw") ? "./mvnw" : "mvn"} -B -q -DskipTests test-compile`;
  if (has("build.gradle") || has("build.gradle.kts")) return `${has("gradlew") ? "./gradlew" : "gradle"} testClasses -q`;
  if (has("tsconfig.json")) return "npx tsc --noEmit";
  if (has("Cargo.toml")) return "cargo check -q --all-targets";
  if (has("go.mod")) return "go vet ./...";
  return null;
}

function detectTest(root: string): string | null {
  const has = (f: string) => fs.existsSync(path.join(root, f));
  if (has("pom.xml")) return `${has("mvnw") ? "./mvnw" : "mvn"} -B -q test`;
  if (has("build.gradle") || has("build.gradle.kts")) return `${has("gradlew") ? "./gradlew" : "gradle"} test -q`;
  if (packageScript(root, "test")) return "npm test --silent";
  // Not `-q`: the case names are the report pb proves locked tests from, and `--no-fail-fast` runs every test
  // binary even after one fails, so a locked test after a failing one still reports.
  if (has("Cargo.toml")) return "CARGO_TERM_COLOR=never cargo test --no-fail-fast";
  if (has("go.mod")) return "go test ./...";
  if (has("pyproject.toml") || has("pytest.ini") || has("setup.cfg")) return "pytest -q";
  return null;
}

function detectLint(root: string): string | null {
  if (packageScript(root, "lint")) return "npm run lint --silent";
  if (fs.existsSync(path.join(root, "Cargo.toml"))) return "cargo clippy -q --all-targets -- -D warnings";
  return null;
}

function detectFormat(root: string): (files: string[]) => string[] {
  const deps = new Set(dependencyNames(readJsonManifest(root)));
  const pom = readManifest(path.join(root, "pom.xml"));
  const pyproject = readManifest(path.join(root, "pyproject.toml")) ?? "";
  const has = (f: string) => fs.existsSync(path.join(root, f));
  return (files) => {
    const out: string[] = [];
    const js = byExtension(files, /\.(?:[cm]?[jt]sx?|vue|json|css|scss|md|html)$/);
    if (deps.has("prettier") && js.length) out.push(`npx prettier --write --ignore-unknown ${words(js)}`);
    const lintable = byExtension(files, /\.(?:[cm]?[jt]sx?|vue)$/);
    if (deps.has("eslint") && lintable.length) out.push(`npx eslint --fix ${words(lintable)}`);
    const java = byExtension(files, /\.(?:java|kt)$/);
    if (pom?.includes("spotless-maven-plugin") && java.length) {
      const regex = java.map((f) => path.join(root, f).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(",");
      out.push(`${has("mvnw") ? "./mvnw" : "mvn"} -B -q spotless:apply -DspotlessFiles=${shellQuote(regex)}`);
    }
    const py = byExtension(files, /\.py$/);
    if (/\bruff\b/.test(pyproject) && hasTool("ruff") && py.length) out.push(`ruff format ${words(py)}`, `ruff check --fix --quiet ${words(py)}`);
    const rs = byExtension(files, /\.rs$/);
    if (has("Cargo.toml") && rs.length) out.push(`cargo fmt -- ${words(rs)}`);
    const go = byExtension(files, /\.go$/);
    if (has("go.mod") && go.length) out.push(`gofmt -w ${words(go)}`);
    return out;
  };
}

/** The analyzers a repository already has: the tool installed and, where it needs one, the project's own config. */
function detectAnalyzers(root: string): (files: string[]) => { name: string; command: string }[] {
  const has = (f: string) => fs.existsSync(path.join(root, f));
  const semgrepConfig = [".semgrep.yml", ".semgrep.yaml", "semgrep.yml", "semgrep.yaml"].find(has);
  const pyproject = readManifest(path.join(root, "pyproject.toml")) ?? "";
  const banditConfig = has(".bandit") ? ".bandit" : /^\[tool\.bandit\]/m.test(pyproject) ? "pyproject.toml" : undefined;
  return (files) => {
    const out: { name: string; command: string }[] = [];
    const sh = byExtension(files, /\.(?:sh|bash)$/);
    if (sh.length && hasTool("shellcheck")) out.push({ name: "shellcheck", command: `shellcheck ${words(sh)}` });
    // The project's own rule file only: `--config auto` would fetch rules over the network.
    if (semgrepConfig && files.length && hasTool("semgrep")) out.push({ name: "semgrep", command: `semgrep scan --config ${shellQuote(semgrepConfig)} --error --metrics=off --quiet ${words(files)}` });
    const py = byExtension(files, /\.py$/);
    if (banditConfig && py.length && hasTool("bandit")) out.push({ name: "bandit", command: `bandit -q -c ${shellQuote(banditConfig)} ${words(py)}` });
    return out;
  };
}

const resolve = (setting: CommandSetting, detect: () => string | null) => (setting === null ? null : setting === "auto" ? detect() : setting);

export function stackCommands(root: string, repoName: string, config: Config): StackCommands {
  const set = repoCommands(config, repoName);
  const formatter = set.format === null ? () => [] : set.format === "auto" ? detectFormat(root) : (files: string[]) => (files.length ? [`${set.format} ${words(files)}`] : []);
  const analyzers =
    set.analyzers === "auto"
      ? detectAnalyzers(root)
      : (files: string[]) => (files.length ? (set.analyzers as string[]).map((command, i) => ({ name: `analyzer ${i + 1}`, command: `${command} ${words(files)}` })) : []);
  return {
    build: resolve(set.build, () => detectBuild(root)),
    test: resolve(set.test, () => detectTest(root)),
    lint: resolve(set.lint, () => detectLint(root)),
    formatFor: formatter,
    analyzersFor: analyzers,
  };
}
