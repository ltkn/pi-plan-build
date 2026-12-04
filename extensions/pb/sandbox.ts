/**
 * The OS boundary pb puts around a shell it doesn't ask about: planning's and pb_try's. What a command may write is
 * decided by the kernel, not read from the command's text, so a script, a variable or a heredoc lands where the
 * boundary lets it or fails. The profile itself is `sandboxCommand` (shell-rules.ts); this module finds the
 * sandbox the machine really has and the folders build tools write to on their own.
 */
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { type Sandbox, sandboxCommand } from "./shell-rules.ts";

const real = (p: string): string | undefined => {
  try {
    return fs.realpathSync(p);
  } catch {
    return undefined;
  }
};

/** macOS keeps a per-user cache beside the temp directory; compilers and SDK tools write there. */
const darwinCacheDir = (): string[] => {
  if (process.platform !== "darwin") return [];
  const dir = spawnSync("/usr/bin/getconf", ["DARWIN_USER_CACHE_DIR"], { encoding: "utf8" }).stdout?.trim();
  return dir ? [dir] : [];
};

/**
 * Downloaded packages and build caches under the home folder, which a build or a test run writes without naming
 * them. Only the cache folders themselves, never the tool's home: `~/.gradle/init.d`, `~/.m2/settings.xml` or
 * `~/.cargo/config.toml` change what every later build runs, so they stay out of reach.
 */
const HOME_CACHES = [
  ".cache", "Library/Caches", ".m2/repository", ".gradle/caches", ".gradle/wrapper", ".gradle/daemon", ".gradle/native", ".gradle/jdks",
  ".npm/_cacache", ".npm/_logs", ".cargo/registry", ".cargo/git", "go/pkg/mod", ".bun/install/cache", ".nuget/packages", ".ivy2/cache", ".sbt/boot",
];

/** The cache folders a sandboxed command may write besides the folders its caller names; existing ones only. */
export const cacheDirs = (): string[] => [...darwinCacheDir(), ...HOME_CACHES.map((dir) => path.join(os.homedir(), dir)).filter((dir) => fs.existsSync(dir))];

/** Set by tests to exercise the text rules that stand in where a machine has no sandbox; never by configuration. */
let switchedOff = false;
export const setSandboxSwitchedOff = (off: boolean): void => {
  switchedOff = off;
};

/** Whether a sandbox with these folders ran its probe, by its settings. */
const proven = new Map<string, boolean>();

/**
 * The OS sandbox this machine offers, proven to work by running one command in it, or undefined: a missing or
 * broken sandbox (no `bwrap`, user namespaces disabled, a nested sandbox) leaves the text rules alone in charge.
 * The probe runs once per set of folders, since a planning session asks for the same one on every command.
 */
export function workingSandbox(writable: string[], protect: string[]): Sandbox | undefined {
  if (switchedOff) return undefined;
  const kind = process.platform === "darwin" && fs.existsSync("/usr/bin/sandbox-exec") ? "sandbox-exec" : process.platform === "linux" ? "bwrap" : undefined;
  if (!kind) return undefined;
  const sandbox: Sandbox = { kind, writable: writable.flatMap((p) => real(p) ?? []), protect: protect.flatMap((p) => real(p) ?? []) };
  const key = JSON.stringify(sandbox);
  if (!proven.has(key)) proven.set(key, spawnSync("/bin/bash", ["-c", sandboxCommand("true", sandbox)], { stdio: "ignore", timeout: 10_000 }).status === 0);
  return proven.get(key) ? sandbox : undefined;
}
